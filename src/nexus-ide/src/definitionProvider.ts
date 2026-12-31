import * as vscode from "vscode";
import { GxFileSystemProvider } from "./gxFileSystem";
import { GxUriParser } from "./utils/GxUriParser";
import { isVariableToken, stripVariablePrefix } from "./utils/GxVariableToken";
import { Logger } from "./utils/Logger";

const VARIABLE_DECLARATION_REGEX = /^\s*&([a-zA-Z0-9_]+)\s*(?:\([^)]*\))?\s*:/;

export class GxDefinitionProvider implements vscode.DefinitionProvider {
  private _cache = new Map<
    string,
    { definition: vscode.Definition; expires: number }
  >();
  private readonly CACHE_TTL = 60000; // 1 minute

  constructor(private readonly provider: GxFileSystemProvider) {}

  async provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position,
    _token: vscode.CancellationToken,
  ): Promise<vscode.Definition | undefined> {
    if (_token?.isCancellationRequested) return undefined;

    const line = document.lineAt(position.line).text;
    const range = document.getWordRangeAtPosition(position);
    if (!range) return undefined;

    const word = document.getText(range);
    const isVar = isVariableToken(document, range, word);
    const symbolName = (isVar ? stripVariablePrefix(word) : word).trim();
    if (!symbolName) return undefined;

    // 0. Cache Check (scoped by document URI and variable prefix)
    const cacheKey = `${document.uri.toString()}:${isVar ? "&" : ""}${symbolName.toLowerCase()}`;
    const cached = this._cache.get(cacheKey);
    if (cached && cached.expires > Date.now()) return cached.definition;

    // 1. Variable Declaration Resolution (Current Object's Variables Part)
    if (isVar) {
      const definition = await this.resolveVariableDefinition(
        document,
        symbolName,
        _token,
      );
      if (_token?.isCancellationRequested) return undefined;
      if (definition) {
        this._cache.set(cacheKey, {
          definition,
          expires: Date.now() + this.CACHE_TTL,
        });
      }
      return definition;
    }

    // 2. Check if it's a Subroutine call: do 'SubName' or do SubName
    const doMatch = line.match(/\bdo\s+['"]?([a-zA-Z0-9_]+)['"]?/i);
    if (doMatch && line.includes(word) && word === doMatch[1]) {
      const subName = doMatch[1];
      const text = document.getText();
      const subDefRegex = new RegExp(`\\b(sub)\\s+['"]?${subName}['"]?`, "gi");
      let match;
      while ((match = subDefRegex.exec(text)) !== null) {
        const startPos = document.positionAt(match.index);
        return new vscode.Location(document.uri, startPos);
      }
    }

    // 3. KB Object Search (Remote)
    try {
      const result = await this.provider.queryObjects(symbolName, 10, 15000);
      if (_token?.isCancellationRequested) return undefined;

      if (result && result.results && result.results.length > 0) {
        // Find exact match first
        const exactMatch = result.results.find(
          (obj: any) => obj.name.toLowerCase() === symbolName.toLowerCase(),
        );
        if (exactMatch) {
          const definition = new vscode.Location(
            GxUriParser.toEditorUri(exactMatch.type, exactMatch.name),
            new vscode.Position(0, 0),
          );
          this._cache.set(cacheKey, {
            definition,
            expires: Date.now() + this.CACHE_TTL,
          });
          return definition;
        }
      }
    } catch (e) {
      Logger.error(`[Nexus IDE] Definition error: ${e}`);
    }

    return undefined;
  }

  private async resolveVariableDefinition(
    document: vscode.TextDocument,
    varName: string,
    token: vscode.CancellationToken,
  ): Promise<vscode.Location | undefined> {
    if (token?.isCancellationRequested) return undefined;

    const info = GxUriParser.parse(document.uri);
    if (!info || !info.type || !info.name) return undefined;

    const variablesUri = GxUriParser.toEditorUri(
      info.type,
      info.name,
      "Variables",
    );

    let variablesText: string | undefined;
    try {
      variablesText = await this.readVariablesPartText(document, variablesUri);
    } catch (e) {
      Logger.error(`[Nexus IDE] Variable definition error: ${e}`);
      return undefined;
    }

    if (token?.isCancellationRequested || !variablesText) return undefined;

    const targetLower = varName.toLowerCase();
    const lines = variablesText.split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
      const lineText = lines[lineIndex];
      const match = lineText.match(VARIABLE_DECLARATION_REGEX);
      if (match && match[1].toLowerCase() === targetLower) {
        const ampIndex = lineText.indexOf("&");
        const startCol = ampIndex >= 0 ? ampIndex : 0;
        const startPos = new vscode.Position(lineIndex, startCol);
        const endPos = new vscode.Position(
          lineIndex,
          startCol + 1 + match[1].length,
        );
        return new vscode.Location(
          variablesUri,
          new vscode.Range(startPos, endPos),
        );
      }
    }

    return undefined;
  }

  private async readVariablesPartText(
    document: vscode.TextDocument,
    variablesUri: vscode.Uri,
  ): Promise<string> {
    const targetUri = variablesUri.toString();
    if (document.uri.toString() === targetUri) {
      return document.getText();
    }

    const openDoc = vscode.workspace.textDocuments.find(
      (candidate) => candidate.uri.toString() === targetUri,
    );
    if (openDoc) {
      return openDoc.getText();
    }

    const raw = await this.provider.readFile(variablesUri);
    return Buffer.from(raw).toString("utf8");
  }
}
