import * as vscode from "vscode";
import { nativeFunctions } from "./gxNativeFunctions";
import { GxFileSystemProvider } from "./gxFileSystem";
import {
  GxCachedParameter,
  GxCachedSignature,
} from "./managers/GxCacheManager";
import { resolveCachedKbSignature } from "./utils/GxSignatureResolver";
import { Logger } from "./utils/Logger";

function formatSignatureParameter(param: GxCachedParameter): string {
  const dir = param.accessor ? `${param.accessor}:` : "";
  const type = param.type ? `: ${param.type}` : "";
  return `${dir}${param.name}${type}`;
}

function buildSignatureDocumentation(
  signature: GxCachedSignature,
): vscode.MarkdownString | undefined {
  if (!signature.objectType && !signature.parmRule) {
    return undefined;
  }

  const md = new vscode.MarkdownString();
  if (signature.objectType) {
    md.appendMarkdown(`(GeneXus ${signature.objectType})`);
  }
  if (signature.parmRule) {
    if (signature.objectType) {
      md.appendMarkdown("\n\n");
    }
    md.appendCodeblock(signature.parmRule, "genexus");
  }
  return md;
}

function buildParameterDocumentation(
  signature: GxCachedSignature,
  param: GxCachedParameter,
): vscode.MarkdownString {
  const md = new vscode.MarkdownString();
  const lines: string[] = [];
  if (param.accessor) {
    lines.push(`**Direction**: \`${param.accessor}\``);
  }
  if (param.type) {
    lines.push(`**Type**: \`${param.type}\``);
  }
  if (signature.objectType) {
    lines.push(`**Object**: GeneXus ${signature.objectType} (${signature.name})`);
  }
  if (lines.length > 0) {
    md.appendMarkdown(lines.join("  \n"));
  }
  if (signature.parmRule) {
    if (lines.length > 0) {
      md.appendMarkdown("\n\n");
    }
    md.appendCodeblock(signature.parmRule, "genexus");
  }
  return md;
}

export class GxSignatureHelpProvider implements vscode.SignatureHelpProvider {
  constructor(private readonly provider: GxFileSystemProvider) {}

  async provideSignatureHelp(
    document: vscode.TextDocument,
    position: vscode.Position,
    token: vscode.CancellationToken,
    _context: vscode.SignatureHelpContext,
  ): Promise<vscode.SignatureHelp | undefined> {
    if (token.isCancellationRequested) {
      return undefined;
    }

    const lineText = document.lineAt(position).text;
    const lineUntilCursor = lineText.substring(0, position.character);

    // Match patterns like MyProc( or &var.Method( or even just (
    // We look for the last open parenthesis that isn't closed
    const lastParenIndex = lineUntilCursor.lastIndexOf("(");
    if (lastParenIndex === -1) return undefined;

    const prefix = lineUntilCursor.substring(0, lastParenIndex).trim();
    const match = prefix.match(/([a-zA-Z0-9_]+)$/);
    if (!match) return undefined;

    const name = match[1];
    const paramsText = lineUntilCursor.substring(lastParenIndex + 1);
    const paramIndex = (paramsText.match(/,/g) || []).length;

    // 1. Check Native Functions (resolved locally with zero Worker requests)
    const native = nativeFunctions.find(
      (f) => f.name.toLowerCase() === name.toLowerCase(),
    );
    if (native) {
      const sig = new vscode.SignatureHelp();
      const si = new vscode.SignatureInformation(
        native.name + native.parameters,
        native.description,
      );
      if (native.paramDetails) {
        si.parameters = native.paramDetails.map(
          (p) => new vscode.ParameterInformation(p.trim()),
        );
      }
      sig.signatures = [si];
      sig.activeSignature = 0;
      sig.activeParameter =
        si.parameters.length > 0
          ? Math.min(paramIndex, si.parameters.length - 1)
          : 0;
      return sig;
    }

    // 2. KB Object Search (shared normalized signature + GxCacheManager)
    try {
      const resolved = await resolveCachedKbSignature(
        this.provider,
        name,
        token,
      );
      if (token.isCancellationRequested || !resolved) {
        return undefined;
      }

      let label = `${resolved.name}(`;
      const parameters: vscode.ParameterInformation[] = [];

      for (let i = 0; i < resolved.parameters.length; i++) {
        if (i > 0) {
          label += ", ";
        }
        const param = resolved.parameters[i];
        const segment = formatSignatureParameter(param);
        const startOffset = label.length;
        label += segment;
        const endOffset = label.length;

        parameters.push(
          new vscode.ParameterInformation(
            [startOffset, endOffset],
            buildParameterDocumentation(resolved, param),
          ),
        );
      }
      label += ")";

      const sig = new vscode.SignatureHelp();
      const si = new vscode.SignatureInformation(
        label,
        buildSignatureDocumentation(resolved),
      );
      si.parameters = parameters;

      sig.signatures = [si];
      sig.activeSignature = 0;
      sig.activeParameter =
        si.parameters.length > 0
          ? Math.min(paramIndex, si.parameters.length - 1)
          : 0;
      return sig;
    } catch (e) {
      Logger.error(`[Nexus IDE] Signature Help error: ${e}`);
    }

    return undefined;
  }
}
