# Espelho local vs leituras MCP: bytes e tokens estimados por tarefa (issue #1091)

Segunda parcela da [#1091](https://github.com/lennix1337/Genexus18MCP/issues/1091), complementar à medição fixa de `tools/list` em [`2026-11-23-tools-list-size.md`](2026-11-23-tools-list-size.md).

Compara o tráfego de entrada e saída de ferramentas (`request + response`, estimado em **4 bytes/token**, mesmo critério de `tools-list-size.js`) em **5 tarefas equivalentes** executadas na mesma KB descartável:

- **Fluxo MCP direto**: `genexus_query`, `genexus_read` (individual e em lote `targets[]`), `genexus_search_source` e `genexus_edit` (`dryRun=true`).
- **Fluxo com espelho local** (árvore nativa gerada por `genexus_io action=export_kb_to_text format=native mode=all`): `glob`, `read_file` e `grep` locais para descoberta/leitura, mantendo o mesmo `genexus_edit` (`dryRun=true`) para a etapa de plano de edição (zero gravações na KB).

Reproduzir:

```powershell
node scripts/bench/mirror-vs-mcp-tokens.js --kb C:\KBs\KBTeste --publish C:\Projetos\Genexus18MCP\publish
```

## Resultados medidos (`C:\KBs\KBTeste955`)

As amostras seguintes são da execução original em 23/11/2026 (código-base 4.7.3); o script agora também está disponível para repetir contra uma instalação publicada atual por `--publish`. Não são medições refeitas sobre 4.7.4.

Alvos selecionados automaticamente: `Test_PCalculaDesconto` (`Procedure/Source`), dependência `PCalculaDesconto` e alvo de chamadores `IsAuthorized` (ambos os fluxos retornaram exatamente os mesmos 4 chamadores: `ListPrograms`, `Trn353`, `ViewTrn353`, `WWTrn353`).

- **Exportação inicial (`format=native`, `mode=all`, padrão `part=Source`)**: `513` arquivos `.gx` (`2.091.081` bytes em disco) em `11.052 ms` (após `8.025 ms` de aquecimento do índice).
- **Atenção ao custo da resposta de exportação**: o JSON retornado por `export_kb_to_text` teve `127.531` bytes (~`31.883` tokens est.) porque lista cada objeto exportado.

| Tarefa | MCP chamadas | MCP bytes | MCP tokens (est.) | Espelho chamadas | Espelho bytes | Espelho tokens (est.) | Variação |
|---|---:|---:|---:|---:|---:|---:|---:|
| `find-object` (Encontrar objeto por nome) | 1 | 653 | ~163 | 1 | 111 | ~28 | -83.0% |
| `read-source` (Ler fonte do objeto) | 1 | 1,630 | ~408 | 1 | 958 | ~240 | -41.2% |
| `find-callers` (Encontrar chamadores/referências) | 1 | 3,173 | ~793 | 1 | 389 | ~97 | -87.7% |
| `trace-flow` (Ler objeto + dependência (2 objetos)) | 1 | 2,407 | ~602 | 2 | 1,175 | ~294 | -51.2% |
| `edit-plan` (Plano de edição (leitura + dryRun)) | 2 | 7,180 | ~1,795 | 2 | 6,501 | ~1,625 | -9.5% |
| **Total (5 tarefas)** | **6** | **15,043** | **~3,761** | **7** | **9,134** | **~2,284** | **-39.3%** |

- **Subtotal só leitura/descoberta (4 primeiras tarefas)**: MCP `4` chamadas / `7.863` bytes (~`1.966` tokens) vs Espelho `5` chamadas / `2.633` bytes (~`658` tokens) -> **`-66.5%`**.
- **Sondagens adicionais na mesma execução**:
  - `genexus_wire action=callers format=toon` sobre a árvore exportada: `864` bytes (~`216` tokens, `-72.8%` vs `genexus_search_source`) em `220,1 ms`.
  - Leitura local + `genexus_io action=validate_kb_text_files format=native` em cópia temporária: `1.679` bytes (~`420` tokens, `isError=false`) em `28,3 ms` (validação sintática apenas; não gera diff do SDK nem substitui `import_text_to_kb`).

## Consistência em segunda KB e outro tipo de objeto

| Execução | Arquivos `.gx` (exportação) | MCP total (bytes / tokens est.) | Espelho total (bytes / tokens est.) | Variação (5 tarefas) | Variação (4 tarefas de leitura) |
|---|---|---:|---:|---:|---:|
| `C:\KBs\KBTeste955` — `Test_PCalculaDesconto` (`Procedure`) | 513 (`11.052 ms`) | 15,043 / ~3,761 | 9,134 / ~2,284 | -39.3% | -66.5% |
| `C:\KBs\KBTeste` — `Test_PCalculaDesconto` (`Procedure`) | 475 (`10.975 ms`) | 15,020 / ~3,755 | 9,134 / ~2,284 | -39.2% | -66.5% |
| `C:\KBs\KBTeste955` — `WWTrn353` (`WebPanel`) | 513 (`13.122 ms`) | 14,792 / ~3,699 | 8,742 / ~2,185 | -40.9% | -67.4% |

## Leitura dos dados

1. **O ganho em leitura e busca é consistente (`-41%` a `-88%` por tarefa; `-66,5%` a `-67,4%` no bloco de leitura/descoberta).** Mesmo no `read-source`, onde o conteúdo bruto do código é quase idêntico (`844 B` no MCP vs `843 B` no `.gx`), o envelope JSON do MCP + metadados + escape de quebras de linha acrescenta ~`690 B` por chamada. Em `find-callers`, o `grep` local elimina a estrutura JSON repetida por hit.
2. **Em tarefas dominadas por escrita/preview, a diferença cai para ~`10%`.** No `edit-plan`, a resposta do `genexus_edit dryRun=true` (`~5,0–5,4 KB`) representa mais de 75% do payload total nos dois caminhos.
3. **Ponto crítico de retorno (break-even): a exportação inicial não deve despejar a lista de objetos no contexto do modelo.** Se o próprio agente chama `export_kb_to_text mode=all`, a resposta de `~127,5 KB` (~`31,9k` tokens) consome mais do que ~21 execuções completas desse pacote de 5 tarefas. Preparado fora do turno do LLM (ou com resposta compacta), a economia começa na primeira tarefa.

## Proposta para facilitar a adoção (próximos passos recomendados)

Como o ganho em leitura/descoberta é consistente (~67% menos payload nessas tarefas), vale facilitar o uso sem criar um mecanismo paralelo ao que já existe na v4.7.3:

1. **Bootstrap do espelho fora do contexto do LLM via CLI**: um subcomando dedicado (ex.: `genexus-mcp mirror init|start --kb <alias> --out <dir>`) ou opção no `init` que executa a exportação inicial e liga `text_mirror_start` antes de abrir a sessão do agente — custo inicial **zero** no contexto do modelo.
2. **Resposta compacta por padrão em `export_kb_to_text` em lote (`summaryOnly: true`)**: omitir ou limitar `objects[]` quando `mode=all` sem `targets[]` (mantendo contagens, falhas e caminho do manifesto `_gxmcp-sdk-text-manifest.json`), reduzindo o retorno de ~`127 KB` para `< 1 KB` quando um agente aciona exportação/catchup.
3. **Filtros de escopo e sinal de frescor no espelho**: permitir filtrar `text_mirror_start` por `module`/`type`/`pathPrefix` (hoje já existentes em `export_kb_to_text`) e documentar a leitura de `.mirror-sync` (`lastProcessedUtc`, `lastError`) para o agente saber quando o espelho está em dia.
4. **Guia curto de fluxo híbrido recomendado**: combinar perfil `adaptive`/`core` (economia fixa de ~`18,7k` tokens no `tools/list` vs `full`) + leitura/busca local no espelho + `genexus_wire` sobre a árvore + gravação via MCP (`genexus_edit`) ou importação a partir de diretório de staging separado (já que o espelho sobrescreve seu próprio diretório no catchup). Deixar explícito quando voltar ao MCP: `WebForm`, `PatternInstance` (WorkWithPlus), objetos homônimos (`HomonymInSameTree`) e qualquer escrita/build.

## O que este benchmark não mede

- **Faturamento real de tokens no cliente/provedor**: não mede prompt caching, tokens de raciocínio/saída do modelo, tentativas extras ou taxa de sucesso fim a fim com um LLM real.
- **Exportação multi-part (`part=all` / `includeVisualParts=true`)**: em objetos com seções grandes de `#Variables`, `#Properties` ou `#WebForm`, ler o arquivo `.gx` inteiro sem fatiar pode gastar mais do que um `genexus_read` de parte única.
- **Dinâmica operacional do espelho em edição contínua**: atraso de atualização após edições no IDE, renomeações, exclusões concorrentes, homônimos e cobertura de WorkWithPlus.
