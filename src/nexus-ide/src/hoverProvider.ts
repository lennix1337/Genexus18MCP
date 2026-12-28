import * as vscode from 'vscode';
import { nativeFunctions } from './gxNativeFunctions';
import { createGxScannerState, scanGxLine } from './utils/GxBlockScanner';
import { isAbortError, linkCancellationToken } from './utils/cancellation';
import { GxUriParser } from './utils/GxUriParser';
import { isVariableToken, stripVariablePrefix } from './utils/GxVariableToken';
import { Logger } from './utils/Logger';
import { hasMcpError } from './utils/McpErrorFormatter';
import { unwrapMcpResponsePayload } from './utils/McpResponseEnvelope';
import { GxFileSystemProvider } from './gxFileSystem';

export const GX_KEYWORDS = new Set([
    'and',
    'by',
    'call',
    'case',
    'commit',
    'defined',
    'delete',
    'do',
    'each',
    'else',
    'elseif',
    'endcase',
    'enddo',
    'endevent',
    'endfor',
    'endif',
    'endnew',
    'endsub',
    'endwhile',
    'event',
    'exit',
    'false',
    'for',
    'if',
    'in',
    'inout',
    'link',
    'msg',
    'new',
    'none',
    'not',
    'null',
    'nullvalue',
    'or',
    'order',
    'otherwise',
    'out',
    'parm',
    'return',
    'rollback',
    'sub',
    'submit',
    'to',
    'true',
    'udp',
    'when',
    'where',
    'while',
]);

interface InFlightVariablesEntry {
    promise: Promise<any[]>;
    waiters: number;
    controller: AbortController;
}

function isTokenInsideCode(
    document: vscode.TextDocument,
    position: vscode.Position,
    range: vscode.Range
): boolean {
    const state = createGxScannerState();
    let codeLine = '';
    for (let lineIdx = 0; lineIdx <= position.line; lineIdx++) {
        const scanned = scanGxLine(document.lineAt(lineIdx).text, lineIdx, state);
        if (lineIdx === position.line) {
            codeLine = scanned.codeText;
        }
    }

    const slice = codeLine.slice(range.start.character, range.end.character);
    return slice.trim().length > 0;
}

function isAttributeNotFoundError(value: unknown): boolean {
    if (!value) return false;
    if (value instanceof Error) {
        return value.message.toLowerCase().includes('attribute not found');
    }
    if (typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const nested =
            record.error && typeof record.error === 'object' && !Array.isArray(record.error)
                ? (record.error as Record<string, unknown>)
                : undefined;
        const code =
            typeof record.code === 'string'
                ? record.code
                : typeof nested?.code === 'string'
                  ? nested.code
                  : '';
        if (code.toLowerCase() === 'attributenotfound') {
            return true;
        }
        const message =
            typeof record.error === 'string'
                ? record.error
                : typeof nested?.message === 'string'
                  ? nested.message
                  : typeof record.message === 'string'
                    ? record.message
                    : '';
        return message.toLowerCase().includes('attribute not found');
    }
    return false;
}

export class GxHoverProvider implements vscode.HoverProvider, vscode.Disposable {
    private readonly _cache = new Map<string, { hover: vscode.Hover | undefined; expires: number }>();
    private readonly _variablesCache = new Map<string, { variables: any[]; expires: number }>();
    private readonly _inFlightVariables = new Map<string, InFlightVariablesEntry>();
    private readonly _cacheTtlMs: number;
    private readonly _now: () => number;
    private readonly _disposables: vscode.Disposable[] = [];
    private _cacheGeneration = 0;

    constructor(
        private readonly provider: GxFileSystemProvider,
        cacheTtlMs = 30000,
        now: () => number = () => Date.now()
    ) {
        this._cacheTtlMs = cacheTtlMs;
        this._now = now;

        const cacheManager = this.provider.cache;
        if (cacheManager) {
            this._disposables.push(
                cacheManager.onDidInvalidateSignatures(() => {
                    this.clearCache();
                }),
                cacheManager.onDidInvalidateSymbols(() => {
                    this.clearCache();
                })
            );
        }
    }

    public clearCache(): void {
        this._cacheGeneration++;
        this._cache.clear();
        this._variablesCache.clear();
        this._inFlightVariables.clear();
    }

    public dispose(): void {
        while (this._disposables.length > 0) {
            this._disposables.pop()?.dispose();
        }
        this.clearCache();
    }

    async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): Promise<vscode.Hover | undefined> {
        if (token?.isCancellationRequested) return undefined;

        const range = document.getWordRangeAtPosition(position);
        if (!range) return undefined;
        if (!isTokenInsideCode(document, position, range)) return undefined;

        const word = document.getText(range);
        const isVariable = isVariableToken(document, range, word);
        const varName = isVariable ? stripVariablePrefix(word).toLowerCase() : '';

        if (isVariable) {
            if (!varName || /^\d+$/.test(varName)) return undefined;
        } else {
            if (word.length < 3 || /^\d+$/.test(word)) return undefined;
        }

        // 0. Cache Check (separate keys for variables vs. bare identifiers)
        const cacheKey = isVariable
            ? `${document.uri.toString()}:var:${varName}`
            : `${document.uri.toString()}:sym:${word.toLowerCase()}`;
        const now = this._now();
        const cached = this._cache.get(cacheKey);
        if (cached && cached.expires > now) return cached.hover;

        this.pruneExpiredCaches(now);

        // 1. Check Native Functions first for bare identifiers (Fast, Local, 0 RPCs)
        if (!isVariable) {
            const wordLower = word.toLowerCase();
            const nativeFunc = nativeFunctions.find(f => f.name.toLowerCase() === wordLower);
            if (nativeFunc) {
                const markdown = new vscode.MarkdownString();
                markdown.appendMarkdown(`### (Native) **${nativeFunc.name}**\n\n`);
                markdown.appendMarkdown(`${nativeFunc.description}\n\n`);
                markdown.appendMarkdown(`**Syntax:** \`${nativeFunc.name}${nativeFunc.parameters}\`\n\n`);
                markdown.appendMarkdown(`**Returns:** \`${nativeFunc.returnType}\`\n\n`);
                if (nativeFunc.example) {
                    markdown.appendMarkdown(`---\n**Example:**\n`);
                    markdown.appendCodeblock(nativeFunc.example, 'genexus');
                }
                const nativeHover = new vscode.Hover(markdown);
                this._cache.set(cacheKey, { hover: nativeHover, expires: this._now() + this._cacheTtlMs });
                return nativeHover;
            }

            // Filter out GeneXus keywords before making any RPC, unless the token
            // is a member/method receiver (e.g. Order.Call()) where it names a KB object.
            const lineText = document.lineAt(position.line).text;
            const isMemberReceiver = lineText[range.end.character] === '.';
            if (!isMemberReceiver && GX_KEYWORDS.has(wordLower)) {
                return undefined;
            }
        }

        const { signal, dispose } = linkCancellationToken(token);
        const startGeneration = this._cacheGeneration;

        try {
            if (signal.aborted || token?.isCancellationRequested) return undefined;

            // 2. Local Variables (&Variable) - bypass 3-char minimum and skip non-variable fallbacks
            if (isVariable) {
                const objName = GxUriParser.getObjectName(document.uri);
                if (!objName) return undefined;

                const variables = await this.getCachedObjectVariables(objName, signal);
                if (signal.aborted || token?.isCancellationRequested || variables === undefined) {
                    return undefined;
                }

                let hover: vscode.Hover | undefined;
                const variable = variables.find(
                    v => typeof v?.name === 'string' && v.name.toLowerCase() === varName
                );
                if (variable) {
                    const markdown = new vscode.MarkdownString();
                    markdown.appendMarkdown(`### (Variable) **&${variable.name}**\n\n`);
                    markdown.appendMarkdown(`**Type:** \`${variable.type}\`\n\n`);
                    hover = new vscode.Hover(markdown);
                }

                if (this._cacheGeneration === startGeneration) {
                    this._cache.set(cacheKey, { hover, expires: this._now() + this._cacheTtlMs });
                }
                return hover;
            }

            // 3. Attribute and Object lookups in parallel (attribute takes precedence over object)
            const [attrResult, queryResult] = await Promise.allSettled([
                this.provider.readAttributeMetadata(word, 15000, signal),
                this.provider.queryObjects(word, 10, 15000, undefined, signal),
            ]);

            if (signal.aborted || token?.isCancellationRequested) return undefined;

            let hover: vscode.Hover | undefined;
            let attrHadError = false;
            let queryHadError = false;

            if (attrResult.status === 'rejected') {
                if (isAbortError(attrResult.reason)) return undefined;
                if (!isAttributeNotFoundError(attrResult.reason)) {
                    attrHadError = true;
                    Logger.error(`[Nexus IDE] Hover attribute error: ${attrResult.reason}`);
                }
            } else {
                const rawAttr = attrResult.value;
                if (rawAttr && hasMcpError(rawAttr)) {
                    if (!isAttributeNotFoundError(rawAttr)) {
                        attrHadError = true;
                    }
                } else if (rawAttr) {
                    const attrData = unwrapMcpResponsePayload(rawAttr) ?? rawAttr;
                    if (attrData && !attrData.error && attrData.name) {
                        const markdown = new vscode.MarkdownString();
                        markdown.appendMarkdown(`### (Attribute) **${attrData.name}**\n\n`);
                        if (attrData.description) markdown.appendMarkdown(`*${attrData.description}*\n\n`);
                        markdown.appendMarkdown(`**Type:** \`${attrData.type}(${attrData.length}${attrData.decimals > 0 ? ',' + attrData.decimals : ''})\`\n\n`);
                        if (attrData.table) {
                            const tableUri = GxUriParser.toEditorUri('Table', attrData.table);
                            markdown.appendMarkdown(`**Base Table:** [${attrData.table}](${tableUri.toString()})\n\n`);
                        }
                        hover = new vscode.Hover(markdown);
                    }
                }
            }

            if (queryResult.status === 'rejected') {
                if (isAbortError(queryResult.reason)) return undefined;
                queryHadError = true;
                Logger.error(`[Nexus IDE] Hover query error: ${queryResult.reason}`);
            } else if (!hover) {
                const rawQuery = queryResult.value;
                if (rawQuery && hasMcpError(rawQuery)) {
                    queryHadError = true;
                } else {
                    const results = Array.isArray(rawQuery?.results)
                        ? rawQuery.results
                        : unwrapMcpResponsePayload(rawQuery)?.results;
                    if (Array.isArray(results) && results.length > 0) {
                        const obj = results.find(
                            (candidate: { name?: string }) =>
                                typeof candidate?.name === 'string' &&
                                candidate.name.toLowerCase() === word.toLowerCase()
                        );
                        if (obj) {
                            const markdown = new vscode.MarkdownString();
                            markdown.appendMarkdown(`### [${obj.type}] **${obj.name}**\n\n`);
                            if (obj.description) markdown.appendMarkdown(`*${obj.description}*\n\n`);
                            if (obj.parm) {
                                markdown.appendCodeblock(obj.parm, 'genexus');
                            }
                            if (obj.snippet) {
                                markdown.appendMarkdown(`---\n**Preview:**\n`);
                                markdown.appendCodeblock(obj.snippet, 'genexus');
                            }
                            hover = new vscode.Hover(markdown);
                        }
                    }
                }
            }

            if (
                this._cacheGeneration === startGeneration &&
                !signal.aborted &&
                !token?.isCancellationRequested &&
                (hover !== undefined || (!attrHadError && !queryHadError))
            ) {
                this._cache.set(cacheKey, { hover, expires: this._now() + this._cacheTtlMs });
            }
            return hover;
        } catch (e) {
            if (!isAbortError(e)) {
                Logger.error(`[Nexus IDE] Hover error: ${e}`);
            }
            return undefined;
        } finally {
            dispose();
        }
    }

    private async getCachedObjectVariables(
        objName: string,
        signal: AbortSignal
    ): Promise<any[] | undefined> {
        if (signal.aborted) return undefined;

        const cacheKey = objName.toLowerCase();
        const now = this._now();
        const cached = this._variablesCache.get(cacheKey);
        if (cached && cached.expires > now) {
            return cached.variables;
        }

        const startGeneration = this._cacheGeneration;
        let entry = this._inFlightVariables.get(cacheKey);
        if (!entry) {
            const controller = new AbortController();
            const createdEntry: InFlightVariablesEntry = {
                waiters: 0,
                controller,
                promise: this.provider
                    .readObjectVariables(objName, 15000, controller.signal)
                    .then(rawVars => {
                        const variables = Array.isArray(rawVars) ? rawVars : [];
                        if (
                            !controller.signal.aborted &&
                            this._cacheGeneration === startGeneration
                        ) {
                            this._variablesCache.set(cacheKey, {
                                variables,
                                expires: this._now() + this._cacheTtlMs,
                            });
                        }
                        return variables;
                    })
                    .finally(() => {
                        if (this._inFlightVariables.get(cacheKey) === createdEntry) {
                            this._inFlightVariables.delete(cacheKey);
                        }
                    }),
            };
            entry = createdEntry;
            this._inFlightVariables.set(cacheKey, entry);
        }

        const activeEntry = entry;
        activeEntry.waiters++;

        let settled = false;
        let onAbort: (() => void) | undefined;

        const abortPromise = new Promise<undefined>(resolve => {
            onAbort = () => {
                if (!settled) {
                    settled = true;
                    activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
                    if (activeEntry.waiters === 0) {
                        activeEntry.controller.abort();
                    }
                    resolve(undefined);
                }
            };
            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener('abort', onAbort, { once: true });
            }
        });

        try {
            const result = await Promise.race([
                activeEntry.promise.then(vars => {
                    if (!settled) {
                        settled = true;
                        activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
                    }
                    return vars;
                }),
                abortPromise,
            ]);
            if (signal.aborted) return undefined;
            return result;
        } catch (e) {
            if (!settled) {
                settled = true;
                activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
            }
            if (!isAbortError(e)) {
                Logger.error(`[Nexus IDE] Error fetching variable hover: ${e}`);
            }
            return undefined;
        } finally {
            if (onAbort) {
                signal.removeEventListener('abort', onAbort);
            }
        }
    }

    private pruneExpiredCaches(now: number): void {
        if (this._cache.size > 100) {
            for (const [k, v] of this._cache) {
                if (v.expires <= now) this._cache.delete(k);
            }
        }
        if (this._variablesCache.size > 50) {
            for (const [k, v] of this._variablesCache) {
                if (v.expires <= now) this._variablesCache.delete(k);
            }
        }
    }
}
