# OXE — agentes (multi-IDE / multi-CLI)

Este repositório empacota o fluxo **OXE** (spec-driven, artefatos em `.oxe/`). O núcleo é agnóstico; o **`oxe-cc`** integra com **várias IDEs e CLIs** (Cursor e GitHub Copilot como caminho padrão conhecido, mais Claude, OpenCode, Gemini, Codex, Windsurf, Antigravity quando instalado com **`--all-agents`** ou flags granulares).

- **npm:** `npx oxe-cc@latest` · pacote `oxe-cc` · [README.md](README.md)
- **Workflows canónicos:** [oxe/workflows/](oxe/workflows/) — editar aqui primeiro; todas as integrações apontam para estes ficheiros. Referência **legado / brownfield:** [oxe/workflows/references/legacy-brownfield.md](oxe/workflows/references/legacy-brownfield.md).
- **CLI:** `oxe-cc install | primer | deliver <init|mode|answer|approve|next|advance|run|resume|status|cancel> | workflow new <slug> | doctor [--ci-parity] | doctor --release | doctor --migrate-layout [--to package] [--apply] | gc | resume | status | mcp | onboard | agents | reevaluate | init-oxe | update | uninstall` + `oxe-cc runtime <status|compile|execute|verify|gates|replay|recover|ci|promote|agents|program|feedback|signoff|dossier|rollback|scorecard>` + `oxe-cc plan lint|done` + jornada `oxe-cc status --journey | grill … | spec check|approve | ship status` + documentos `oxe-cc prd lint | rfc new|accept|reject|list | decision add|status|import|publish | decision "<texto>" --by po|tl --card <KEY> | docs publish|check` + CR de teste congelado `oxe-cc cr open|approve|list|show|apply` + ALM `oxe-cc alm status|push|sync|move|link|defect|queue|ack|evidence` (Jira, Azure DevOps, `github-issues` via `gh` ou `gitlab-issues` via `glab`) + lanes paralelas `oxe-cc lanes register|list|conflicts|budget|ci-dispatched` + `oxe-cc release status <versão>` (o que falta para a tag) — ver [README.md](README.md#cli-oxe-cc).
- **SDK:** `require('oxe-cc')` ou `import { createClient } from 'oxe-cc'` (CJS + ESM nativo) expõe `createClient(projectRoot)`, `runDoctorChecks`, `health`, `workflows`, `install`, `manifest`, `agents`, `verifyRun` e bridges `operational.*` do runtime enterprise — ver [lib/sdk/README.md](lib/sdk/README.md).

---

## Trilha principal (7 comandos)

```
/oxe              → onde estou / o que faço / help / perguntas situacionais
/oxe-quick        → tarefa pequena, sem cerimônia
/oxe-spec         → nova feature: perguntas → requisitos → roteiro
                    flags: --refresh, --full, --research, --deep, --ui
/oxe-plan         → tarefas por onda (--agents para multi-agente)
/oxe-execute      → implementar (A: 1 sessão | B: por onda | C: por tarefa)
                    flags: --note, --debug, --deep-diagnosis, --checkpoint, --iterative
/oxe-verify       → validar e fechar o ciclo (retro automática)
                    flags: --gaps, --security, --ui, --pr, --diff, --skip-retro
/oxe-ship         → entregar: PR → CI/merge → deploy → docs → close
                    flags: --local (só commit), --defect "…" --origin US-n
```

`/oxe-spec` conduz a descoberta como **grill** (uma pergunta por vez, com a resposta recomendada; `--fast` para blocos). Toda etapa termina com **um** próximo passo (`oxe-cc status --json`); `oxe-cc status --journey` mostra o mapa da jornada.

## Trilha avançada

```
/oxe-deliver      → entrega autônoma ponta a ponta (primer → briefing → single-ok/auto → F1..Fn → FINAL_SMOKE → DELIVERY.md)
/oxe-session      → criar, alternar, retomar, fechar ou migrar sessões OXE
/oxe-dashboard    → visão web simplificada ao vivo para revisão, aprovação e entrega pronta
```

## Administrativa / plataforma

```
/oxe-capabilities → catálogo nativo de capabilities
/oxe-alm          → ALM (Jira / Azure DevOps): setup, push, fila do MCP, defeitos
/oxe-skill        → skills OXE via @<id>
oxe-cc azure      → provider Azure local-first
```

## Comandos legados (v1.1.0 — funcionam com aviso de migração)

```
/oxe-ask          → incorporado por /oxe "pergunta"
/oxe-scan         → incorporado por /oxe-spec --refresh / --full
/oxe-research     → incorporado por /oxe-spec --research
/oxe-ui-spec      → incorporado por /oxe-spec --ui
/oxe-obs          → incorporado por /oxe-execute --note
/oxe-debug        → incorporado por /oxe-execute --debug
/oxe-forensics    → incorporado por /oxe-execute --deep-diagnosis
/oxe-checkpoint   → incorporado por /oxe-execute --checkpoint
/oxe-loop         → incorporado por /oxe-execute --iterative
/oxe-validate-gaps → incorporado por /oxe-verify --gaps
/oxe-security     → incorporado por /oxe-verify --security
/oxe-ui-review    → incorporado por /oxe-verify --ui
/oxe-review-pr    → incorporado por /oxe-verify --pr
/oxe-retro        → incorporado por /oxe-verify (retro automática)
/oxe-project      → incorporado por /oxe-session milestone|workstream
```

## Profiles de execução (`profile` em `.oxe/config.json`)

| Profile | `discuss_before_plan` | `verification_depth` | `after_verify_suggest_uat` | `scan_max_age_days` |
|---------|-----------------------|---------------------|---------------------------|---------------------|
| `balanced` (padrão) | false | standard | false | 0 |
| `strict` | true | thorough | true | 14 |
| `fast` | false | quick | false | 0 |
| `legacy` | true | thorough | true | 0 |
| `lean` | false | standard | false | 0 |

Keys explícitas no `config.json` **prevalecem** sobre os valores do profile. O profile `lean` define também `plan_ceremony: "lean"` (plano = testes congelados + arquivo de papel, gerado por `oxe-cc plan build`; workflows de `oxe/workflows/lean/`) — ver `oxe/templates/CONFIG.md`.

## Plan-Driven Dynamic Agents (PDDA)

Com `/oxe-plan --agents` (ou sugerido quando 3+ domínios detectados):
- `runId` único por demanda — nunca reutilizado entre planos
- `role` específico ao domínio desta entrega (não genérico)
- `model_hint` por agente: `"fast"` / `"balanced"` / `"powerful"` (schema v3)
- `persona` por agente: `executor`, `planner`, `verifier`, `researcher`, `debugger`, `architect`, `ui-specialist`, `db-specialist`
- Execute exibe o `model_hint` ao iniciar cada agente para o usuário configurar o modelo

Blueprints em `.oxe/plan-agents.json` (schema 3). Protocolo inter-agente: `oxe/workflows/references/plan-agent-chat-protocol.md`.

## Personas de agentes (`oxe/personas/`)

8 personas builtin: `executor`, `planner`, `verifier`, `researcher`, `debugger`, `architect`, `ui-specialist`, `db-specialist`. Personas customizadas do projeto ficam em `.oxe/personas/`.

## Integrações IDE

- **Cursor:** slash commands em `~/.cursor/commands/` (gerados por `npm run sync:cursor`)
- **GitHub Copilot (VS Code):** prompt files em `.github/prompts/` + `.github/copilot-instructions.md`
- **Claude Code:** commands em `~/.claude/commands/`
- **OpenCode / Gemini / Codex / Windsurf / Antigravity:** via `oxe-cc --all-agents`

## Instruções para agentes de IA

Quando o utilizador pedir uma etapa OXE por linguagem natural, seguir o ficheiro `oxe/workflows/<passo>.md` correspondente **sem atalhar passos**. Ler os artefatos em `.oxe/` antes de qualquer ação — nunca partir de suposições sobre o estado do projeto.

Os wrappers por runtime podem carregar metadata cognitiva (`oxe_reasoning_mode`, `oxe_question_policy`, `oxe_output_contract`, `oxe_tool_profile`, `oxe_confidence_policy`), mas o comportamento canónico continua no workflow. Use essa metadata para adaptar a postura do agente sem bifurcar a lógica do OXE por ferramenta.

Para `execute` e `verify`, o comportamento atual esperado é **runtime-first**: se `oxe-cc runtime` estiver disponível, preferir `runtime compile/project/verify/gates` e tratar markdown como projeção derivada; se o runtime não puder ser executado, declarar `fallback legado` explicitamente.

Para publicação, o gate local esperado passa por `npm test`, `npm run release:pack-check` e `oxe-cc doctor --release --write-manifest`. Essa verificação deve falhar se houver drift de versão, topo inválido no `CHANGELOG`, ausência da árvore canónica `oxe/`, `workflow-runtime-contracts.json` inválido, wrapper dirty após sync, runtime não compilado, pacote npm com artefatos indevidos ou ausência dos relatórios `.oxe/release/*.json` exigidos pela release, incluindo `runtime-real-report.json` a partir da `1.9.1`, `multi-agent-real-report.json` e, a partir da `1.21.0`, `scorecard-report.json` com o scorecard de **2 projetos reais** dentro das metas (`scripts/reference-projects.cjs` + `oxe-cc runtime scorecard --release-report`).
