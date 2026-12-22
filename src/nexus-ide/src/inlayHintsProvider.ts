import * as vscode from "vscode";
import { CONFIG_SECTION } from "./constants";
import { GxFileSystemProvider } from "./gxFileSystem";
import { GxFunction, nativeFunctions } from "./gxNativeFunctions";
import {
  GxCachedParameter,
  GxCachedSignature,
  GxParameterDirection,
} from "./managers/GxCacheManager";
import { Logger } from "./utils/Logger";

export const DEFAULT_MAX_CONCURRENT_SIGNATURE_REQUESTS = 4;
const SIGNATURE_INSPECT_TIMEOUT_MS = 15000;

export interface InlayHintsConfig {
  enabled: boolean;
  forLiteralParameters: boolean;
  forOtherParameters: boolean;
  showInDirection: boolean;
  suppressForMatchingArgumentName: boolean;
}

export function readInlayHintsConfig(): InlayHintsConfig {
  const cfg = vscode.workspace.getConfiguration(CONFIG_SECTION);
  return {
    enabled: cfg.get<boolean>("inlayHints.enabled", true),
    forLiteralParameters: cfg.get<boolean>("inlayHints.forLiteralParameters", true),
    forOtherParameters: cfg.get<boolean>("inlayHints.forOtherParameters", true),
    showInDirection: cfg.get<boolean>("inlayHints.showInDirection", true),
    suppressForMatchingArgumentName: cfg.get<boolean>(
      "inlayHints.suppressForMatchingArgumentName",
      false,
    ),
  };
}

export interface NativeResolvedParameter {
  name: string;
  description?: string;
}

export interface NativeResolvedSignature {
  name: string;
  description: string;
  parametersSignature: string;
  returnType: string;
  parameters: NativeResolvedParameter[];
}

export function parseNativeFunctionParameters(
  fn: Pick<GxFunction, "parameters" | "paramDetails">,
): NativeResolvedParameter[] {
  if (Array.isArray(fn.paramDetails) && fn.paramDetails.length > 0) {
    const parsed: NativeResolvedParameter[] = [];
    for (const detail of fn.paramDetails) {
      const trimmed = detail.trim();
      if (!trimmed) continue;
      const colonIdx = trimmed.indexOf(":");
      if (colonIdx > 0) {
        const name = trimmed.substring(0, colonIdx).trim();
        const description = trimmed.substring(colonIdx + 1).trim();
        if (name) {
          parsed.push({ name, description: description || undefined });
        }
      } else {
        parsed.push({ name: trimmed });
      }
    }
    if (parsed.length > 0) {
      return parsed;
    }
  }

  const raw = (fn.parameters || "").trim();
  const inner = raw.replace(/^\(/, "").replace(/\)$/, "").trim();
  if (!inner) {
    return [];
  }

  return inner
    .split(",")
    .map((part) => part.trim().replace(/^['"]|['"]$/g, ""))
    .filter((part) => part.length > 0 && part !== "...")
    .map((name) => ({ name }));
}

const nativeSignatureMap: ReadonlyMap<string, NativeResolvedSignature> = (() => {
  const map = new Map<string, NativeResolvedSignature>();
  for (const fn of nativeFunctions) {
    const key = fn.name.trim().toLowerCase();
    if (!key) continue;
    map.set(key, {
      name: fn.name,
      description: fn.description,
      parametersSignature: fn.parameters,
      returnType: fn.returnType,
      parameters: parseNativeFunctionParameters(fn),
    });
  }
  return map;
})();

export function resolveNativeSignature(
  name: string,
): NativeResolvedSignature | undefined {
  return nativeSignatureMap.get(name.trim().toLowerCase());
}

function normalizeDirection(value: unknown): GxParameterDirection | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (normalized === "in" || normalized === "out" || normalized === "inout") {
    return normalized;
  }
  return undefined;
}

export function normalizeInspectSignature(
  requestedName: string,
  result: any,
): GxCachedSignature | null {
  if (!result || typeof result !== "object" || result.error) {
    return null;
  }

  const rawParams = Array.isArray(result.parameters) ? result.parameters : [];
  if (rawParams.length === 0 && !result.parmRule && !result.signature) {
    return null;
  }

  const parameters: GxCachedParameter[] = [];
  for (const raw of rawParams) {
    if (!raw || typeof raw !== "object") {
      continue;
    }

    const rawName =
      typeof raw.name === "string" && raw.name.trim().length > 0
        ? raw.name.trim()
        : typeof raw.accessor === "string" &&
            !normalizeDirection(raw.accessor) &&
            raw.accessor.trim().length > 0
          ? raw.accessor.trim()
          : "";

    if (!rawName) {
      continue;
    }

    const cleanName = rawName.replace(/^&/, "");
    const accessor =
      normalizeDirection(raw.accessor) ?? normalizeDirection(raw.direction);
    const type =
      typeof raw.type === "string" && raw.type.trim().length > 0
        ? raw.type.trim()
        : typeof raw.typeName === "string" && raw.typeName.trim().length > 0
          ? raw.length
            ? `${raw.typeName.trim()}(${raw.length})`
            : raw.typeName.trim()
          : undefined;

    parameters.push({
      name: cleanName,
      accessor,
      type,
    });
  }

  const parmRule =
    typeof result.parmRule === "string" && result.parmRule.trim().length > 0
      ? result.parmRule.trim()
      : typeof result.signature === "string" && result.signature.trim().length > 0
        ? result.signature.trim()
        : undefined;

  return {
    name:
      typeof result.name === "string" && result.name.trim().length > 0
        ? result.name.trim()
        : requestedName,
    objectType:
      typeof result.type === "string" && result.type.trim().length > 0
        ? result.type.trim()
        : undefined,
    parmRule,
    parameters,
  };
}

const IGNORED_KEYWORDS = new Set<string>([
  "parm",
  "if",
  "elseif",
  "else",
  "endif",
  "do",
  "while",
  "enddo",
  "for",
  "each",
  "endfor",
  "where",
  "when",
  "case",
  "otherwise",
  "endcase",
  "order",
  "defined",
  "by",
  "unique",
  "using",
  "new",
  "endnew",
  "not",
  "and",
  "or",
  "in",
  "like",
  "return",
  "print",
  "sub",
  "endsub",
  "event",
  "endevent",
  "default",
  "error",
  "noaccept",
  "ref",
  "prompt",
  "hidden",
  "color",
  "add",
  "subtract",
  "serial",
  "call",
  "udp",
  "submit",
  "link",
  "popup",
  "webform",
  "character",
  "varchar",
  "longvarchar",
  "numeric",
  "date",
  "datetime",
  "boolean",
]);

export interface ParsedCallArgument {
  index: number;
  startOffset: number;
  text: string;
}

export interface ParsedCallSite {
  callee: string;
  arguments: ParsedCallArgument[];
}

interface CalleeChain {
  segments: string[];
  startsWithAmp: boolean;
  precededByDot: boolean;
}

type Frame =
  | {
      kind: "call";
      callee: string;
      args: ParsedCallArgument[];
      argIndex: number;
      currentArgStart: number;
      currentArgEnd: number;
    }
  | {
      kind: "paren";
    }
  | {
      kind: "skip";
    };

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95
  );
}

function resolveCalleeFromChain(chain: CalleeChain | null): {
  callee: string | null;
  skipSubtree: boolean;
} {
  if (!chain || chain.segments.length === 0) {
    return { callee: null, skipSubtree: false };
  }

  if (chain.startsWithAmp || chain.precededByDot) {
    return { callee: null, skipSubtree: false };
  }

  if (chain.segments.length === 1) {
    const single = chain.segments[0];
    const lower = single.toLowerCase();
    if (lower === "parm") {
      return { callee: null, skipSubtree: true };
    }
    if (IGNORED_KEYWORDS.has(lower)) {
      return { callee: null, skipSubtree: false };
    }
    return { callee: single, skipSubtree: false };
  }

  // Dotted chain: only accept Receiver.Call(...) and Receiver.Udp(...)
  const last = chain.segments[chain.segments.length - 1].toLowerCase();
  if (last === "call" || last === "udp") {
    const targetSegments = chain.segments.slice(0, -1);
    const target = targetSegments.join(".");
    if (
      targetSegments.length === 1 &&
      IGNORED_KEYWORDS.has(target.toLowerCase())
    ) {
      return { callee: null, skipSubtree: false };
    }
    return { callee: target, skipSubtree: false };
  }

  return { callee: null, skipSubtree: false };
}

function markTokenOnTopCallFrame(
  stack: Frame[],
  start: number,
  end: number,
): void {
  const top = stack[stack.length - 1];
  if (top && top.kind === "call") {
    if (top.currentArgStart === -1) {
      top.currentArgStart = start;
    }
    top.currentArgEnd = end;
  }
}

export function scanCallSitesInText(
  text: string,
  token?: vscode.CancellationToken,
): ParsedCallSite[] {
  const results: ParsedCallSite[] = [];
  const stack: Frame[] = [];
  let skipDepth = 0;
  let lastChain: CalleeChain | null = null;
  let pendingDot = false;

  const len = text.length;
  let i = 0;

  while (i < len) {
    if (token?.isCancellationRequested) {
      return [];
    }

    const ch = text[i];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    // Single-line comment // ...
    if (ch === "/" && i + 1 < len && text[i + 1] === "/") {
      i += 2;
      while (i < len && text[i] !== "\n") {
        i++;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && i + 1 < len && text[i + 1] === "*") {
      i += 2;
      while (i + 1 < len && !(text[i] === "*" && text[i + 1] === "/")) {
        i++;
      }
      i = i + 1 < len ? i + 2 : len;
      continue;
    }

    // String literal "..." or '...'
    if (ch === '"' || ch === "'") {
      const start = i;
      const quote = ch;
      i++;
      while (i < len) {
        if (text[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          if (i + 1 < len && text[i + 1] === quote) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      if (skipDepth === 0) {
        markTokenOnTopCallFrame(stack, start, i);
      }
      lastChain = null;
      pendingDot = false;
      continue;
    }

    // Dot operator (continues a callee chain if one is active)
    if (ch === ".") {
      if (skipDepth === 0) {
        markTokenOnTopCallFrame(stack, i, i + 1);
      }
      pendingDot = true;
      i++;
      continue;
    }

    // Variable or identifier (&var or Ident)
    if (
      (ch === "&" && i + 1 < len && isIdentStart(text[i + 1])) ||
      isIdentStart(ch)
    ) {
      const start = i;
      const hasAmp = ch === "&";
      if (hasAmp) {
        i++;
      }
      const identStart = i;
      while (i < len && isIdentPart(text[i])) {
        i++;
      }
      const ident = text.substring(identStart, i);

      if (skipDepth === 0) {
        markTokenOnTopCallFrame(stack, start, i);
      }

      if (pendingDot) {
        if (lastChain && !hasAmp) {
          lastChain.segments.push(ident);
        } else {
          lastChain = {
            segments: [ident],
            startsWithAmp: hasAmp,
            precededByDot: true,
          };
        }
      } else {
        lastChain = {
          segments: [ident],
          startsWithAmp: hasAmp,
          precededByDot: false,
        };
      }
      pendingDot = false;
      continue;
    }

    // Open parenthesis
    if (ch === "(") {
      if (skipDepth > 0) {
        skipDepth++;
        stack.push({ kind: "skip" });
      } else {
        const { callee, skipSubtree } = resolveCalleeFromChain(lastChain);
        markTokenOnTopCallFrame(stack, i, i + 1);
        if (skipSubtree) {
          skipDepth = 1;
          stack.push({ kind: "skip" });
        } else if (callee) {
          stack.push({
            kind: "call",
            callee,
            args: [],
            argIndex: 0,
            currentArgStart: -1,
            currentArgEnd: -1,
          });
        } else {
          stack.push({ kind: "paren" });
        }
      }
      lastChain = null;
      pendingDot = false;
      i++;
      continue;
    }

    // Comma separating arguments in the top call frame
    if (ch === ",") {
      if (skipDepth === 0) {
        const top = stack[stack.length - 1];
        if (top && top.kind === "call") {
          if (top.currentArgStart !== -1 && top.currentArgEnd > top.currentArgStart) {
            const argText = text
              .substring(top.currentArgStart, top.currentArgEnd)
              .trim();
            if (argText.length > 0) {
              top.args.push({
                index: top.argIndex,
                startOffset: top.currentArgStart,
                text: argText,
              });
            }
          }
          top.argIndex++;
          top.currentArgStart = -1;
          top.currentArgEnd = -1;
        }
      }
      lastChain = null;
      pendingDot = false;
      i++;
      continue;
    }

    // Close parenthesis
    if (ch === ")") {
      const popped = stack.pop();
      if (popped?.kind === "skip") {
        skipDepth = Math.max(0, skipDepth - 1);
      } else if (popped?.kind === "call") {
        if (
          popped.currentArgStart !== -1 &&
          popped.currentArgEnd > popped.currentArgStart
        ) {
          const argText = text
            .substring(popped.currentArgStart, popped.currentArgEnd)
            .trim();
          if (argText.length > 0) {
            popped.args.push({
              index: popped.argIndex,
              startOffset: popped.currentArgStart,
              text: argText,
            });
          }
        }
        if (popped.args.length > 0) {
          results.push({
            callee: popped.callee,
            arguments: popped.args,
          });
        }
      }

      if (skipDepth === 0) {
        markTokenOnTopCallFrame(stack, i, i + 1);
      }
      lastChain = null;
      pendingDot = false;
      i++;
      continue;
    }

    // Date literal #...#
    if (ch === "#") {
      const start = i;
      i++;
      while (i < len && text[i] !== "#" && text[i] !== "\n") {
        i++;
      }
      if (i < len && text[i] === "#") {
        i++;
      }
      if (skipDepth === 0) {
        markTokenOnTopCallFrame(stack, start, i);
      }
      lastChain = null;
      pendingDot = false;
      continue;
    }

    // Any other punctuation / operator / number character
    if (skipDepth === 0) {
      markTokenOnTopCallFrame(stack, i, i + 1);
    }
    lastChain = null;
    pendingDot = false;
    i++;
  }

  return results;
}

export function isLiteralArgument(argText: string): boolean {
  const trimmed = argText.trim();
  if (!trimmed) {
    return false;
  }
  // Double-quoted or single-quoted string literal
  if (
    /^"(?:[^"\\]|\\.|"")*"$/.test(trimmed) ||
    /^'(?:[^'\\]|\\.|'')*'$/.test(trimmed)
  ) {
    return true;
  }
  // Numeric literal (with optional sign)
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
    return true;
  }
  // Boolean or null literal
  if (/^(?:true|false|null)$/i.test(trimmed)) {
    return true;
  }
  // GeneXus date/datetime literal (#2026-01-01#)
  if (/^#[^#]+#$/.test(trimmed)) {
    return true;
  }
  return false;
}

export function doesArgumentMatchParameter(
  argText: string,
  paramName: string,
): boolean {
  const trimmedArg = argText.trim();
  if (!/^&?[A-Za-z_][A-Za-z0-9_]*$/.test(trimmedArg)) {
    return false;
  }
  const normalizedArg = trimmedArg.replace(/^&/, "").toLowerCase();
  const normalizedParam = paramName.trim().replace(/^&/, "").toLowerCase();
  return normalizedArg.length > 0 && normalizedArg === normalizedParam;
}

export function formatParameterHintLabel(
  paramName: string,
  accessor: GxParameterDirection | undefined,
  showInDirection: boolean,
): string {
  const cleanName = paramName.trim().replace(/^&/, "");
  if (accessor === "out" || accessor === "inout") {
    return `${accessor}:${cleanName}:`;
  }
  if (accessor === "in" && showInDirection) {
    return `in:${cleanName}:`;
  }
  return `${cleanName}:`;
}

function buildKbParameterTooltip(
  signature: GxCachedSignature,
  param: GxCachedParameter,
): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  const direction = param.accessor ? `\`${param.accessor}\` ` : "";
  const typeText = param.type ? `: \`${param.type}\`` : "";
  md.appendMarkdown(`${direction}**${param.name}**${typeText}`);
  if (signature.parmRule) {
    md.appendMarkdown("\n\n");
    md.appendCodeblock(signature.parmRule, "genexus");
  }
  if (signature.objectType) {
    md.appendMarkdown(`\n*(GeneXus ${signature.objectType}: ${signature.name})*`);
  }
  return md;
}

function buildNativeParameterTooltip(
  signature: NativeResolvedSignature,
  param: NativeResolvedParameter,
): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  md.appendMarkdown(`**${param.name}**`);
  if (param.description) {
    md.appendMarkdown(` — ${param.description}`);
  }
  md.appendMarkdown("\n\n");
  md.appendCodeblock(
    `${signature.name}${signature.parametersSignature}${signature.returnType ? ` -> ${signature.returnType}` : ""}`,
    "genexus",
  );
  if (signature.description) {
    md.appendMarkdown(`\n${signature.description}`);
  }
  return md;
}

function raceWithCancellation<T>(
  promise: Promise<T>,
  token: vscode.CancellationToken,
): Promise<T | undefined> {
  if (token.isCancellationRequested) {
    return Promise.resolve(undefined);
  }
  return new Promise<T | undefined>((resolve, reject) => {
    const sub = token.onCancellationRequested(() => {
      sub.dispose();
      resolve(undefined);
    });
    promise.then(
      (value) => {
        sub.dispose();
        resolve(token.isCancellationRequested ? undefined : value);
      },
      (err) => {
        sub.dispose();
        if (token.isCancellationRequested) {
          resolve(undefined);
        } else {
          reject(err);
        }
      },
    );
  });
}

export class GxInlayHintsProvider
  implements vscode.InlayHintsProvider, vscode.Disposable
{
  private readonly _onDidChangeInlayHints = new vscode.EventEmitter<void>();
  public readonly onDidChangeInlayHints: vscode.Event<void> =
    this._onDidChangeInlayHints.event;

  private readonly _disposables: vscode.Disposable[] = [];
  private readonly _maxConcurrency: number;

  constructor(
    private readonly provider: GxFileSystemProvider,
    options?: { maxConcurrency?: number },
  ) {
    this._maxConcurrency = Math.max(
      1,
      options?.maxConcurrency ?? DEFAULT_MAX_CONCURRENT_SIGNATURE_REQUESTS,
    );

    this._disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration(`${CONFIG_SECTION}.inlayHints`)) {
          this._onDidChangeInlayHints.fire();
        }
      }),
      this.provider.cache.onDidInvalidateSignatures(() => {
        this._onDidChangeInlayHints.fire();
      }),
    );
  }

  public refresh(): void {
    this._onDidChangeInlayHints.fire();
  }

  public async provideInlayHints(
    document: vscode.TextDocument,
    range: vscode.Range,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlayHint[]> {
    if (token.isCancellationRequested) {
      return [];
    }

    const config = readInlayHintsConfig();
    if (
      !config.enabled ||
      (!config.forLiteralParameters && !config.forOtherParameters)
    ) {
      return [];
    }

    const text = document.getText(range);
    if (!text) {
      return [];
    }

    const callSites = scanCallSitesInText(text, token);
    if (token.isCancellationRequested || callSites.length === 0) {
      return [];
    }

    // Collect unique non-native callees that need KB signature lookup
    const kbCalleesByKey = new Map<string, string>();
    for (const site of callSites) {
      if (resolveNativeSignature(site.callee)) {
        continue;
      }
      const key = site.callee.trim().toLowerCase();
      if (key && !kbCalleesByKey.has(key)) {
        kbCalleesByKey.set(key, site.callee);
      }
    }

    const kbSignatures = new Map<string, GxCachedSignature | null>();
    if (kbCalleesByKey.size > 0) {
      const entries = Array.from(kbCalleesByKey.entries());
      let cursor = 0;
      const workerCount = Math.min(this._maxConcurrency, entries.length);

      const worker = async (): Promise<void> => {
        while (cursor < entries.length) {
          if (token.isCancellationRequested) {
            return;
          }
          const idx = cursor++;
          const [key, calleeName] = entries[idx];

          // Fast path: cache hit avoids scheduling a backend call
          const cached = this.provider.cache.getSignature(key);
          if (cached.hit) {
            kbSignatures.set(key, cached.value);
            continue;
          }

          if (token.isCancellationRequested) {
            return;
          }

          try {
            const resolved = await raceWithCancellation(
              this.provider.cache.getOrFetchSignature(key, async () => {
                const raw = await this.provider.inspectObject(
                  calleeName,
                  ["signature"],
                  SIGNATURE_INSPECT_TIMEOUT_MS,
                );
                return normalizeInspectSignature(calleeName, raw);
              }),
              token,
            );
            if (token.isCancellationRequested) {
              return;
            }
            kbSignatures.set(key, resolved ?? null);
          } catch (err) {
            Logger.debug(
              `[Nexus IDE] Inlay hints signature lookup failed for '${calleeName}': ${err}`,
            );
            kbSignatures.set(key, null);
          }
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
    }

    if (token.isCancellationRequested) {
      return [];
    }

    const baseOffset = document.offsetAt(range.start);
    const hints: vscode.InlayHint[] = [];

    for (const site of callSites) {
      if (token.isCancellationRequested) {
        return [];
      }

      const nativeSig = resolveNativeSignature(site.callee);
      if (nativeSig) {
        for (const arg of site.arguments) {
          const param = nativeSig.parameters[arg.index];
          if (!param) continue;

          if (!this.shouldShowHintForArg(arg.text, param.name, config)) {
            continue;
          }

          const position = document.positionAt(baseOffset + arg.startOffset);
          const hint = new vscode.InlayHint(
            position,
            formatParameterHintLabel(param.name, undefined, config.showInDirection),
            vscode.InlayHintKind.Parameter,
          );
          hint.paddingRight = true;
          hint.tooltip = buildNativeParameterTooltip(nativeSig, param);
          hints.push(hint);
        }
        continue;
      }

      const key = site.callee.trim().toLowerCase();
      const kbSig = kbSignatures.get(key);
      if (!kbSig || kbSig.parameters.length === 0) {
        continue;
      }

      for (const arg of site.arguments) {
        const param = kbSig.parameters[arg.index];
        if (!param) continue;

        if (!this.shouldShowHintForArg(arg.text, param.name, config)) {
          continue;
        }

        const position = document.positionAt(baseOffset + arg.startOffset);
        const hint = new vscode.InlayHint(
          position,
          formatParameterHintLabel(
            param.name,
            param.accessor,
            config.showInDirection,
          ),
          vscode.InlayHintKind.Parameter,
        );
        hint.paddingRight = true;
        hint.tooltip = buildKbParameterTooltip(kbSig, param);
        hints.push(hint);
      }
    }

    return hints;
  }

  private shouldShowHintForArg(
    argText: string,
    paramName: string,
    config: InlayHintsConfig,
  ): boolean {
    const literal = isLiteralArgument(argText);
    if (literal && !config.forLiteralParameters) {
      return false;
    }
    if (!literal && !config.forOtherParameters) {
      return false;
    }
    if (
      config.suppressForMatchingArgumentName &&
      doesArgumentMatchParameter(argText, paramName)
    ) {
      return false;
    }
    return true;
  }

  public dispose(): void {
    for (const d of this._disposables) {
      d.dispose();
    }
    this._onDidChangeInlayHints.dispose();
  }
}
