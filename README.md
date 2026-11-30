<div align="center">

<p align="center">
  <img src="assets/readme-banner.svg" alt="OXE — Orchestrated eXperience Engineering" width="920" />
</p>

[![npm](https://img.shields.io/npm/v/oxe-cc.svg?style=flat-square)](https://www.npmjs.com/package/oxe-cc)
[![license](https://img.shields.io/npm/l/oxe-cc.svg?style=flat-square)](LICENSE)

**Framework OXE — Orchestrated eXperience Engineering**

Desenvolvimento assistido por IA com especificação, contexto persistente, execução rastreável e verificação por evidências — independente da IDE ou do agente.

```bash
npx oxe-cc@latest
```

**Versão:** `1.23.2` · **Node.js:** `>=18`

</div>

---

## Modo Autônomo Ponta a Ponta (`oxe-cc primer` + `oxe-cc deliver`)

Quer instalar o OXE, deixar seu agente de IA compreender o uso em 5 segundos, entregar um briefing completo e receber a versão implementada e verificada?

```bash
# 1. O agente aprende o protocolo único em < 80 linhas (ou via MCP `oxe_primer`)
npx oxe-cc primer

# 2. Briefing → SPEC + Fases F1..Fn (pergunta single-ok vs. auto se omitido)
npx oxe-cc deliver init --from briefing.md --approval single-ok   # ou --approval auto

# 3a. No chat (Antigravity, Claude Code, Cursor, Copilot, Codex): loop guiado + MCP
npx oxe-cc deliver next --json
npx oxe-cc deliver advance --json

# 3b. No terminal (headless): executa F1..Fn + FINAL_SMOKE + DELIVERY.md sozinho
npx oxe-cc deliver run --from briefing.md --approval auto --executor claude --max-budget-usd 10
```

- **Proteções mecânicas:** testes congelados verificados por SHA-256 (anti-cheat), anti-stub, regressão cumulativa entre fases, auto-cura (`PHASE_HEAL`) com circuit breaker (`PAUSED_BLOCKED`), smoke HTTP real em porta efêmera (`probeHttpServerSmoke`), ondas paralelas para `write_set` disjunto, auto-branch/commit local (`deliver/<slug>` + `OXE-Deliver:`) e `DELIVERY.md` com comandos testados — sem jamais executar `git push` ou `npm publish` sem seu OK explícito.
- **SDK CJS & ESM nativo:** `const { createClient } = require('oxe-cc')` ou `import { createClient } from 'oxe-cc'` para integrar status, primer, onboard, ci-parity, multi-agente e `deliver` diretamente em scripts e CI (ver [lib/sdk/README.md](lib/sdk/README.md)).

---

## Por que o OXE existe

Agentes de IA escrevem código rapidamente, mas velocidade sem método costuma gerar quatro problemas: contexto perdido entre conversas, requisitos implícitos, mudanças difíceis de auditar e uma falsa sensação de conclusão porque “o código parece pronto”.

O OXE adiciona uma camada de engenharia entre a intenção humana e a execução do agente:

```text
objetivo
   ↓
contexto e decisões persistidos em .oxe/
   ↓
spec → plan → execute → verify
   ↓
código + evidências + aprendizado para o próximo ciclo
```

O framework não substitui a IDE, o modelo ou o processo da equipe. Ele oferece um protocolo comum para que Cursor, GitHub Copilot, Claude, OpenCode, Gemini, Codex, Windsurf e outros runtimes trabalhem sobre o mesmo estado canônico.

### O que muda na prática

| Sem uma camada de método | Com OXE |
|---|---|
| O contexto fica preso no chat | Estado e decisões ficam em `.oxe/` |
| Cada agente interpreta a demanda de um jeito | Workflows canônicos definem o contrato de cada etapa |
| O plano descreve tarefas, mas não prova conclusão | Cada tarefa nasce com uma forma explícita de verificar |
| Trocar de IDE significa recomeçar a explicação | As integrações projetam o mesmo núcleo para cada runtime |
| “Terminou” significa apenas que o código foi gerado | `verify` exige critérios, evidências, integração e riscos |
| Erros e decisões se perdem entre ciclos | Memory e Learning Kernel alimentam os próximos planos |

### Benefícios esperados

- **Menos reexplicação:** o agente reconstrói contexto a partir de artefatos pequenos e selecionados por workflow.
- **Escopo mais previsível:** requisitos, decisões e exclusões são registrados antes da mutação.
- **Execução auditável:** runs, eventos, checkpoints, gates e evidências formam uma trilha operacional.
- **Verificação independente:** o resultado é confrontado com critérios de aceite, não apenas com o plano produzido.
- **Portabilidade:** o método permanece igual mesmo quando a equipe troca de IDE, CLI ou modelo.
- **Escala proporcional:** tarefas pequenas usam um fluxo lean; entregas complexas ganham sessões, ondas e agentes especializados.

---

## Evidência operacional do projeto

O OXE procura demonstrar suas próprias promessas no pipeline do repositório. O snapshot abaixo vem da validação local da **1.21.0** (versão que não chegou ao npm; a publicada seguinte foi a 1.21.1), registrada em **3 de novembro de 2026**, e ainda não foi refeito para a 1.22 nem para a 1.23. Não representa métricas de adoção externa nem de produtividade humana.

| Indicador verificável | Resultado |
|---|---:|
| Testes raiz | **749/749** |
| Testes do runtime TypeScript | **482/482** |
| Cenários smoke, runtime real, recovery e multiagente | **30/30** |
| Benchmarks e2e com oráculo (`e2e-linkly`, `e2e-program`) | **2/2 · 4/4**, falso verde 0 |
| Cobertura de linhas/statements | **81,78%** |
| Cobertura de funções | **93,35%** |
| Cobertura de branches | **65,02%** |
| Vulnerabilidades em dependências de produção (`npm audit --omit=dev`) | **0** |
| Arquivos validados no tarball npm | **553** |

**Projetos reais de referência** (`scripts/reference-projects.cjs`, executor `claude -p`, evidência em [`release-evidence/`](release-evidence/)):

| Projeto | Fases | Tarefas na 1ª tentativa | Turnos | Custo | Oráculo independente | Scorecard |
|---|---:|---:|---:|---:|---|---|
| `ledger-api` (API HTTP em Node puro) | 2/2 | **10/10** | 36 | US$ 1,65 | verde | dentro das metas |
| `mdlint` (linter de Markdown em CLI) | 2/2 | **10/10** | 42 | US$ 1,93 | verde | dentro das metas |

A primeira execução do `ledger-api` teve um **falso verde**, e o oráculo pegou: o servidor gerado deixava a conexão aberta depois de responder 413, e o critério citava o 413 sem que o teste congelado o exercitasse. Disso saiu o OXB-030, uma regra do `plan lint` que cobra no teste congelado os termos verificáveis do critério. O projeto foi reconstruído do zero, e esse run não entra no scorecard.

Esses números são recalculados pelos gates do repositório. Consulte [QUALITY-GATES.md](docs/QUALITY-GATES.md) e [RELEASE-READINESS.md](docs/RELEASE-READINESS.md) para o contrato completo. Métricas de produto devem ser interpretadas como sinais: cobertura não substitui bons critérios, contagem de testes não mede valor entregue e número de agentes não equivale a produtividade.

---

## Comece em cinco minutos

### 1. Instale no projeto

```bash
cd meu-projeto
npx oxe-cc@latest
```

O instalador cria um `.oxe/` enxuto e adiciona as integrações escolhidas. Artefatos como `SPEC.md`, `PLAN.md`, runs, sessões e mapas nascem sob demanda.

### 2. Confirme a saúde

```bash
npx oxe-cc doctor
npx oxe-cc status --full
```

### 3. Entregue um objetivo

```text
/oxe adicionar importação de CSV com validação e histórico
```

O `/oxe` encaminha o objetivo: pequeno vai para `/oxe-quick`; o resto, para `/oxe-spec`. Cada etapa termina com **um** próximo passo, vindo de `oxe-cc status --json` (`nextStep`, `cursorCmd`, `reason`). Para o modo autônomo (Conductor, Agent ou Swarm Mode), peça explicitamente: "faz sozinho de ponta a ponta".

### 4. Ou controle o ciclo manualmente

```text
/oxe-spec
/oxe-plan
/oxe-execute
/oxe-verify
/oxe-ship
```

Ao terminar, o projeto contém não só a implementação, mas também os requisitos, decisões, evidências e lições que explicam como ela foi construída.

---

## Escolha o fluxo certo

### Nano — mudança pequena e isolada

```text
/oxe-quick → objetivo → passos curtos → implementação → verify
```

Use para texto, configuração, estilo, teste pontual ou bug local. O Quick evita SPEC e PLAN longos, mas preserva objetivo e verificação. Promova para o ciclo Standard quando surgirem API pública, segurança, muitos arquivos ou mais de dois domínios.

### Standard — padrão para features e refatorações

```text
/oxe → /oxe-spec → /oxe-plan → /oxe-execute → /oxe-verify
```

É o fluxo recomendado para a maioria das entregas. A spec define o problema, o plan converte critérios em tarefas verificáveis, o execute implementa com tracking e o verify fecha o ciclo por evidência.

### Full — entregas complexas ou de equipe

```text
/oxe-session new <nome>
  → /oxe-spec --full --research
  → /oxe-plan --agents
  → /oxe-execute por onda
  → /oxe-dashboard
  → /oxe-verify --gaps --security --pr
  → /oxe-session close
```

Use quando existirem três ou mais domínios, trabalho paralelo, risco operacional, modernização brownfield ou necessidade de aprovação intermediária.

### Guia rápido de decisão

| Situação | Fluxo sugerido |
|---|---|
| Correção local bem compreendida | `/oxe-quick` |
| Nova feature ou refatoração relevante | ciclo Standard |
| UI com contrato visual | `/oxe-spec --ui` → ciclo Standard → `/oxe-verify --ui` |
| Segurança, autenticação ou dados sensíveis | profile `strict` + `--research` + `--security` |
| Bug intermitente durante execução | `/oxe-execute --debug` |
| Falha persistente após tentativas | `/oxe-execute --deep-diagnosis` |
| Modernização de legado | sessão + `--full --research` + execução por onda |
| Revisão antes do merge | `/oxe-verify --pr --gaps` |
| Trabalho simultâneo em frentes diferentes | `/oxe-session workstream new <nome>` |
| Não sei onde o ciclo parou | `/oxe` ou `oxe-cc status --full` |

---

## A trilha principal

São sete comandos para o uso cotidiano (os mesmos do [AGENTS.md](AGENTS.md)):

| Comando | Responsabilidade |
|---|---|
| `/oxe` | Entrada universal: situação, ajuda, pergunta contextual ou objetivo (encaminha para quick ou spec) |
| `/oxe-quick` | Demanda pequena com miniobjetivo, passos e verificação |
| `/oxe-spec` | Perguntas → pesquisa opcional → requisitos → roteiro → aprovação |
| `/oxe-plan` | Plano test-first por ondas; `--agents` gera blueprint multiagente |
| `/oxe-execute` | Implementação completa, por onda ou por tarefa, com runtime tracking |
| `/oxe-verify` | Critérios, evidências, integração, riscos, UAT e retrospectiva (automática) |
| `/oxe-ship` | Entrega: PR → CI/merge → deploy → docs → close; `--local` só commita; `--defect` registra defeito pós-entrega |

Toda etapa termina com **um** próximo passo, o de `oxe-cc status --json`; `oxe-cc status --journey` mostra o mapa da jornada.

### Flags que absorvem fluxos especializados

```text
/oxe-spec --refresh           atualiza o mapa do codebase
/oxe-spec --full              força scan completo
/oxe-spec --research          pesquisa ou spike técnico
/oxe-spec --deep              aumenta profundidade da investigação
/oxe-spec --ui                produz UI-SPEC

/oxe-execute --note "texto"   registra observação contextual
/oxe-execute --debug          diagnóstico técnico inline
/oxe-execute --deep-diagnosis investigação pós-falha persistente
/oxe-execute --checkpoint "x" snapshot nomeado
/oxe-execute --iterative      retries controlados por onda

/oxe-verify --gaps            auditoria de cobertura dos critérios
/oxe-verify --security        auditoria OWASP aderente ao stack
/oxe-verify --ui              compara implementação com UI-SPEC
/oxe-verify --pr              revisão do PR/diff
/oxe-verify --diff A...B      revisão de intervalo específico
/oxe-verify --skip-retro      não gera retrospectiva ao fechar
```

Os antigos comandos `scan`, `research`, `debug`, `forensics`, `checkpoint`, `security`, `ui-review`, `review-pr` e `retro` continuam reconhecidos, mas os estágios acima são a interface preferencial.

---

## Modo autônomo e agentes dinâmicos

Quando o usuário pede explicitamente o modo autônomo (`/oxe <objetivo>` com "faz sozinho de ponta a ponta"), o Conductor aplica uma heurística explícita:

| Complexidade | Sinal típico | Modo |
|---|---|---|
| simples | 1 domínio e até 3 arquivos esperados | Agent Mode |
| média | 1–2 domínios e aproximadamente 3–8 arquivos | Agent Mode |
| complexa | 3+ domínios, 8+ arquivos ou integração transversal | Swarm Mode |

### Agent Mode

O próprio Conductor executa a demanda com a persona adequada. A sessão fica registrada em `.oxe/agent/AGENT-SESSION.json` e passa por verificação antes de fechar.

### Swarm Mode

O trabalho é decomposto em tarefas e ondas. Agentes recebem papéis específicos, ownership de arquivos, dependências e `model_hint`. Um reviewer adversarial e um verifier independente avaliam a integração. O run fica em `.oxe/swarm/<run-id>/`.

### Personas builtin

`executor`, `planner`, `verifier`, `researcher`, `debugger`, `architect`, `ui-specialist` e `db-specialist`. Personas customizadas podem ser adicionadas em `.oxe/personas/`.

O princípio é **Plan-Driven Dynamic Agents**: os agentes derivam do plano da demanda atual e são invalidados ao terminar. Eles não são uma equipe genérica permanente.

---

## Como o OXE mantém contexto sem inflar o prompt

### Estado canônico em disco

`.oxe/STATE.md` é a porta de entrada curta. Os demais artefatos aparecem quando necessários:

```text
.oxe/
├── STATE.md                 fase e próximo passo
├── config.json              profile e políticas
├── SPEC.md                  requisitos e critérios
├── PLAN.md                  ondas, tarefas e verificação
├── VERIFY.md                evidências e resultado
├── context/packs/           contexto selecionado por workflow
├── runs/                    estado operacional e journal
├── sessions/                ciclos isolados
├── memory/                  memória persistente
├── swarm/                   coordenação multiagente
└── release/                 evidências dos gates de publicação
```

Use `oxe-cc map` para distinguir o que já existe do que será criado sob demanda.

### Context Engine

Cada workflow declara artefatos obrigatórios, opcionais, tier de contexto e política de freshness. O engine seleciona e comprime apenas o necessário:

```bash
oxe-cc context build --workflow plan
oxe-cc context inspect --workflow verify --json
```

### Memory e Learning Kernel

Memória de repositório, decisões, observações e lições são recuperadas antes de novos runs. Ao final do `verify`, a retrospectiva automática destila padrões úteis e evita que o próximo ciclo dependa da lembrança de uma conversa antiga.

---

## Runtime enterprise: execução como estado, não como narrativa

Em `execute` e `verify`, o caminho recomendado é runtime-first. O runtime compila SPEC e PLAN para um grafo formal, registra transições e depois projeta Markdown para leitura humana.

```text
SPEC + PLAN
   ↓ runtime compile
ExecutionGraph + verification suite
   ↓ execute / events / gates
ACTIVE-RUN + journal + evidence
   ↓ runtime verify
verification manifest + risk ledger
   ↓ project
VERIFY.md e demais projeções
```

Comandos principais:

```bash
oxe-cc runtime status
oxe-cc runtime compile
oxe-cc runtime execute
oxe-cc runtime verify
oxe-cc runtime gates list
oxe-cc runtime recover
oxe-cc runtime promote --target pr_draft
```

Executor (`runtime execute --adapter`):

| Adapter | Como roda | Credencial |
|---|---|---|
| `claude` | `claude -p` (Claude Code headless) por turno; as tools rodam no runtime, sob a allowlist do nó e contidas no workspace | nenhuma — usa o login do Claude Code |
| `grok` | `grok --prompt-file` (Grok headless) por turno; as tools do Grok ficam desligadas e as do runtime executam o JSON | nenhuma — usa o login do Grok, ou `XAI_API_KEY` |
| `http` | API OpenAI-compatível (`--base-url`, padrão Anthropic `/v1`) | `--api-key` ou `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` |

Sem `--adapter`, o runtime usa `http` quando há chave ou `--base-url`. Sem chave, usa o primeiro CLI instalado nesta ordem: `claude`, `grok`, `antigravity`. `oxe-cc runtime providers` lista o que foi detectado. O prompt de cada tarefa leva o trecho dela no PLAN, o contrato do IMPLEMENTATION-PACK, o FIXTURE-PACK, o estado atual dos arquivos do escopo e as lições; custo e turnos por tarefa aparecem no RUN-SUMMARY.

Isso permite pausar, retomar, repetir uma onda, recuperar um journal interrompido e exigir aprovação formal sem depender do histórico do chat.

### Programa por fases (aplicações com várias fases)

Um `ROADMAP.md` aprovado vira um programa executável fase a fase. Cada fase é um ciclo completo (plan → execute → verify) e fecha num gate:

```bash
oxe-cc runtime program init           # ROADMAP.md → .oxe/program/PROGRAM.json
oxe-cc runtime program start          # ativa a próxima fase (ordem do roteiro)
oxe-cc plan lint                      # PLAN.json: schema, ondas, escopos, A* só da fase
oxe-cc runtime execute && oxe-cc runtime verify   # verify inclui a regressão das fases fechadas
oxe-cc runtime program close          # gate: verify + regressão + contratos → commit local da fase
oxe-cc runtime program status
```

- **Regressão acumulada:** os checks executáveis de cada fase fechada são congelados em `.oxe/program/regression/` e rodam (`reg-<fase>-*`) no verify das fases seguintes. Uma fase não fecha se quebrar uma anterior.
- **Contratos de interface:** os `symbols` do IMPLEMENTATION-PACK são verificados estaticamente (JS/TS). Um módulo sem o export contratado falha com `exports_missing`.
- **Contexto que escala:** o prompt de cada tarefa recebe `## Interfaces disponíveis`, com os exports e assinaturas das fases fechadas e das dependências, em vez dos arquivos inteiros.
- **Mudar o programa com trilha (1.21.2):** `oxe-cc spec amend A40 --append "…" --by tl --reason "…" [--additive]` emenda um critério de qualquer fase (CR `spec_gap` com a linha antes/depois). `oxe-cc spec add criterion A42 --text "…" --verify "…" [--risk P1]` e `spec add requirement R14 …` criam ids novos, sem duplicata nem buraco. A linha do critério é escrita pelas colunas do cabeçalho: com a coluna Risco, `--risk` é obrigatório, e uma coluna que o comando não preenche faz o comando falhar. `oxe-cc program phase add --after F7 --title "…" --acceptance A42,A43` insere uma fase e renumera só as fases ainda não iniciadas. `oxe-cc program phase edit F3 --add-acceptance A58 --add-requirements R17` edita uma fase; critérios novos entram numa fase ainda não iniciada ou em planning sem tentativa executada, e `oxe-cc program criterion move A3 --from F1 --to F11` move um critério (tirando-o do plano atual quando a fase de origem está ativa). Cada mudança vai para `program/changes.ndjson`. Se o `.oxe/` estiver no .gitignore, `oxe-cc program export --out docs/oxe` (ou `program.export_dir` no config) mantém SPEC, ROADMAP, PROGRAM.json e changes.ndjson versionados.
- **Branch do programa em dia com a main (1.21.2):** `oxe-cc runtime sync --from origin/main` faz o merge local (para e aborta no conflito) e roda de novo, segmento a segmento e sem executor, o verify das tarefas done cujos `files` mudaram na base: verde continua done, vermelho reabre. `oxe-cc runtime promote T7 --base main` cria uma branch a partir da base com os checkpoints da tarefa e os commits dos testes congelados (cherry-pick -x), roda o `pr:ready` do projeto e grava o corpo do PR em arquivo. Push e `gh pr create --body-file` só com `--open-pr`, nunca com force-push nem label.
- **`PLAN.json` canônico:** `/oxe-plan` grava `PLAN.json` (`oxe/schemas/plan.schema.json`) ao lado do `PLAN.md`. O runtime lê o JSON, e o markdown é o fallback.

`npm run test:e2e-program` roda o benchmark do app "taskboard": 3 fases, oráculo independente por fase e uma mutação que quebra a fase 1 durante a fase 3. Com `--real --adapter claude`, ele também mede custo e turnos por fase.

### Aceite congelado, correção e maturidade medida (1.19–1.21)

Ir de SPEC a verify é a parte fácil. O OXE cobre também o que acontece quando o resultado não está certo, completo ou do jeito que o usuário queria, e mede se o fluxo está entregando:

- **Aceite congelado:** o planner escreve os testes de aceite antes da execução. O runtime congela o hash deles; o executor não pode editá-los, e o verify exige que o teste nomeado tenha rodado (`proof_not_executed`).
- **Gates do projeto** (`phase_gates`): typecheck, lint, a suíte de governança do repositório e a CI (`runtime ci --attach <run>`) rodam no verify da fase. Um gate vermelho abre sozinho um change request com a saída, e o executor recebe as regras do repositório no prompt.
- **Ciclo de correção** (`runtime feedback`): toda pushback vira um CR classificado (`defect`, `spec_gap`, `constraint` ou `new_scope`) e se liga ao que foi impactado; reabrir uma tarefa é explícito (`--reopen`), e uma tarefa concluída com commit nunca é reaberta em silêncio. **O CR só fecha quando um teste congelado ligado a ele fica verde.**
- **Dossiê vivo por fase** (`runtime dossier`): contexto, arquitetura, techspec com Prova, diário com handoff, decisões e notas. O texto humano é preservado, e o dossiê aponta drift.
- **Execução honesta e com orçamento:**
  - `--budget-turns`/`--budget-usd`: o teto nunca é ultrapassado; o runtime para entre tentativas;
  - verify mesmo quando a tentativa esgota os turnos;
  - `done` persistido no PLAN.json;
  - checkpoint por tarefa na convenção de commit do projeto, com `runtime rollback --task Tn`.
- **Ambiente e incerteza:** `oxe-cc doctor --project` compara a máquina com `engines`, `.nvmrc` e o lockfile. Uma tarefa `kind: spike` responde uma pergunta técnica com evidência antes do código.
- **Maturidade medida** (`runtime scorecard`):

  | Métrica | Meta |
  |---|---|
  | Tarefas concluídas na 1ª tentativa | ≥ 80% |
  | Turnos pagos por trabalho já concluído | 0 |
  | Estouro de orçamento | 0 |
  | CR fechado sem prova | 0 |
  | CR aberto depois de um verify verde | 0 |

  O release só sai com o scorecard de dois projetos reais dentro das metas. `scripts/reference-projects.cjs` constrói esses projetos de ponta a ponta com executor real e oráculo independente.

Detalhes em [plan-json-acceptance-program.md](oxe/workflows/references/plan-json-acceptance-program.md).

---

## Sessões, workstreams e milestones

Sessões isolam ciclos longos e evitam colisão entre artefatos:

```text
/oxe-session new checkout
/oxe-session status
/oxe-session switch sessions/s002-checkout
/oxe-session close
```

Workstreams organizam frentes paralelas; milestones agrupam entregas maiores:

```text
/oxe-session workstream new backend
/oxe-session workstream switch frontend
/oxe-session milestone new beta
/oxe-session milestone audit
```

Para trabalho diário, `oxe-cc status --full` é a inspeção preferencial. O `oxe-cc dashboard` é opt-in para revisão visual de planos, ondas, agentes, checkpoints, gates e evidências.

---

## Instalação por ambiente

### Instalação padrão

```bash
npx oxe-cc@latest
```

### Todas as integrações suportadas

```bash
npx oxe-cc@latest --all-agents
```

| Ambiente | Superfície instalada/invocação |
|---|---|
| Cursor | comandos em `~/.cursor/commands/`; use `/oxe` |
| GitHub Copilot no VS Code | `.github/copilot-instructions.md` + `.github/prompts/`; habilite `chat.promptFiles` |
| Copilot CLI | skills em `~/.copilot/skills/`; recarregue com `/skills reload` |
| Claude Code | comandos em `~/.claude/commands/` |
| OpenCode | comandos nas pastas de configuração OpenCode |
| Gemini CLI | comandos em `~/.gemini/commands/`; use `/commands reload` |
| Codex | skills em `~/.agents/skills` e prompts em `~/.codex/prompts` |
| Windsurf | workflows globais do Windsurf |
| Antigravity | skills na árvore do Gemini Antigravity |

Flags relevantes:

| Flag | Uso |
|---|---|
| `--cursor`, `--copilot`, `--copilot-cli` | instala uma integração específica |
| `--opencode`, `--gemini`, `--codex`, `--windsurf`, `--antigravity` | instala somente o runtime indicado |
| `--ide-local` | mantém integrações suportadas dentro do repositório |
| `--ide-global` | instala integrações no HOME do usuário |
| `--local` | layout mínimo em `.oxe/` |
| `--layout core` | assets estáticos (workflows, templates, personas, schemas…) em `.oxe/core/`, raiz `.oxe/` com até 5 entradas; projeto existente: `oxe-cc doctor --migrate-layout --apply` |
| `--layout package` | nenhuma cópia do framework: workflows, templates, personas, agentes e schemas vêm do pacote `oxe-cc` instalado (sempre a mesma versão da CLI) e o projeto guarda só o estado (~1 MB a menos por projeto e por worktree); personalizações em `.oxe/custom/` são materializadas por cima; **padrão para projeto novo quando o `oxe-cc` está no PATH ou no `node_modules`** (sem ele, a cópia `nested`); projeto existente: `oxe-cc doctor --migrate-layout --to package --apply` |
| `--global` | layout clássico com `oxe/` canônico na raiz |
| `--oxe-only` | instala o núcleo sem integrações de IDE |
| `--dry-run` | mostra as alterações sem gravar |
| `--force` | atualiza/sobrescreve artefatos gerenciados |

CI sem interação:

```bash
OXE_NO_PROMPT=1 npx oxe-cc@latest --oxe-only --no-global-cli
```

Atualização e remoção:

```bash
npx oxe-cc update --check
npx oxe-cc update --if-newer
npx oxe-cc uninstall --ide-only
npx oxe-cc uninstall --global-cli
```

No WSL, use uma instalação do Node dentro do próprio WSL.

---

## Profiles de execução

Defina `profile` em `.oxe/config.json`:

| Profile | Indicado para | Comportamento |
|---|---|---|
| `balanced` | maioria das features | cerimônia e verificação moderadas |
| `fast` | manutenção de baixo risco | menos discussão e verificação rápida |
| `strict` | segurança, API pública, dados e releases | discussão, verificação profunda e UAT |
| `legacy` | brownfield e stacks pouco conhecidas | investigação e verificação thorough |
| `lean` | contrato fechado, time que quer menos cerimônia | os mesmos testes congelados, gates e sign-off; plano = testes + arquivo de papel (`oxe-cc plan build`), workflows `oxe/workflows/lean/`, `phase close` fecha a fase sem agente |

```json
{
  "profile": "strict",
  "security_in_verify": true,
  "plan_confidence_threshold": 90,
  "runtime": {
    "quotas": {
      "max_retries_per_task": 2
    }
  }
}
```

Chaves explícitas prevalecem sobre os defaults do profile.

---

## Capabilities, plugins e Azure

Capabilities são extensões nativas declarativas do projeto:

```bash
oxe-cc capabilities list
oxe-cc capabilities install <id>
oxe-cc capabilities update
```

Plugins adicionam hooks de lifecycle. A instalação via CLI aceita somente pacotes npm validados; plugins por path devem ser criados e referenciados explicitamente no `config.json`:

```bash
oxe-cc plugins list
oxe-cc plugins install <pacote> [versão]
```

O provider Azure é local-first e usa Azure CLI, inventário materializado, dry-run e checkpoint antes de mutações:

```bash
oxe-cc azure auth login --tenant <tenant-id>
oxe-cc azure auth set-subscription --subscription <dev-sub-id>
oxe-cc azure sync --diff
oxe-cc azure find api --type servicebus
oxe-cc azure operations list
```

---

## CLI de referência

| Comando | Função |
|---|---|
| `oxe-cc install` | instala núcleo e integrações |
| `oxe-cc doctor` | valida estrutura, configuração e saúde lógica |
| `oxe-cc doctor --release --write-manifest` | executa o gate de release e grava o manifesto |
| `oxe-cc doctor --project` | compara a máquina com `engines`, `.nvmrc` e o lockfile do projeto |
| `oxe-cc plan lint [--dry-verify] [--resume] [--only T5,T6] [--changed] [--no-preflight]` | valida o PLAN.json, os gates, o pack, o mesmo preflight do execute (autoavaliação, confiança, ambiente) e se cada verify está vermelho pelo motivo certo; "ok" quer dizer que o execute não recusa. O dry-verify mostra uma linha por comando no stderr, e `--resume` retoma uma rodada interrompida sem rodar de novo o que já passou na mesma árvore |
| `oxe-cc plan done Tn` | marca uma tarefa concluída (com o checkpoint) no PLAN.json |
| `oxe-cc plan build --from <papéis> [--auto-close-imports] [--fix-stale-paths] [--pair-as-deps]` | monta PLAN.json, PLAN.md e o pack a partir dos planos de papel; fecha o escopo com quem importa um arquivo removido, corrige um caminho que foi movido e ordena o contrato antes de quem o consome |
| `oxe-cc decision add --title "…" [--context "…"] [--consequences "…"] [--check "<cmd>"] [--alt "texto::motivo"] [--supersedes D-…]` | registra uma decisão em `.oxe/program/decisions.ndjson` e publica o ADR em `docs/adr/` (`adr: false` desliga; `adr: { "dir": "…" }` muda a pasta). O `--check` vira gate no verify da fase |
| `oxe-cc decision status <id> <active\|superseded\|retired> --reason "…" [--superseded-by D-…]` | muda o status de uma decisão (o registro continua só de acréscimo); o ADR e o índice acompanham, e o `plan lint` avisa tarefa que cita decisão não vigente |
| `oxe-cc decision "<texto>" --by po\|tl --card <KEY> [--adr] [--apply]` | a decisão do PO ou do tech lead tomada no card: vai para o registro com autor e card e, com `--apply`, vira um comentário Markdown no card (**Decisão (PO\|TL)**, o texto, quem, data e D-NN); `--adr` escreve o ADR mesmo com `adr: false`. É aprovação da pessoa: o hook bloqueia o agente (ele propõe com `decision add --proposed`) |
| `oxe-cc cr open [<KEY\|CR-id>] --test <arquivo> [--assertion "…"]… --reason "…" [--card <KEY>]` · `cr approve <id> --by po\|tl [--note "…"] [--apply]` · `cr list [--pending]` · `cr show <id>` · `cr apply [<id>]` | o CR para mudar teste de aceite **congelado**: `open` registra arquivos, asserções e motivo; `approve` (só a pessoa — o hook bloqueia o agente) grava quem e quando e carimba `OXE-CR: …` no cabeçalho de cada teste; a mudança no teste é aceita no `runtime commit-task` (registrada como `plan amend-test --reason <CR>`), sem CR continua `acceptance_tampered` |
| `oxe-cc alm evidence <KEY> --file <relatório.md\|relatório.json> [--title "…"] [--apply]` | evidência de desempenho no card numa seção única "Evidência de desempenho (OXE)", substituída a cada publicação; `.json` (linhas ou `{rows, runs}`) vira tabela Antes/Depois/Δ com as execuções como links; `--title` faz subseções |
| `oxe-cc decision import [--from .oxe/DISCUSS.md]` · `oxe-cc decision publish [--out <pasta>]` | traz a tabela D-NN do DISCUSS para o registro, com os mesmos IDs · regera os ADRs e o `README.md` da pasta, preservando o texto escrito fora dos marcadores |
| `oxe-cc grill start|ask|answer|fact|defer|confirm|term|conflict|resolve|status|close|export` | a descoberta da spec como árvore de decisões: uma pergunta por vez, cada uma com a resposta recomendada, retomável entre sessões (`.oxe/grill/`). O `close` só aceita sem ramo aberto, sem contradição e com glossário, e então grava `.oxe/GLOSSARY.md` e as decisões (→ ADRs) |
| `oxe-cc spec check [--fast]` · `oxe-cc spec approve --by <papel>` | portão de qualidade do upstream (R→A, Risco e Como verificar, PRD, glossário, grill fechado, decisões, RFC para P0/P1, ROADMAP) · aprovação registrada, só sobre check verde |
| `oxe-cc alm refine <KEY…> | --jql "…"` · `alm refine lint` · `alm refine apply <KEY> [--confirm-overwrite]` | relê os cards do Jira para um spec guiado por tipo (história, bug, tarefa, épico): coleta só de leitura, reescrita pelo agente sem inventar ("A confirmar" + pergunta), lint, e apply só pelo escritor (`spec-v1`, texto original preservado em comentário). `alm.ready_gate` barra item sem `spec-v1` em "Em andamento" |
| `oxe-cc trace [--json]` · `oxe-cc trace publish [--apply]` | o grafo de rastreabilidade (PRD, SPEC, decisões e ADRs, RFC, PLAN, CRs, cards) e as pontas soltas, cada uma com a correção; `publish` mantém em cada card um comentário "Documentos (OXE)" (PRD, critérios com evidência, ADRs, CRs) |
| `oxe-cc alm metrics [--jql "…"] [--max N]` | o quadro em números: tempo por coluna, lead e cycle time, vazão semanal, WIP por coluna (com `alm.wip`) e o gargalo; relatório em `.oxe/alm/metrics.md` |
| `oxe-cc status --journey [--json]` · `oxe-cc ship status [--offline]` | o mapa da jornada (etapas 0 a 9) com o próximo passo · o estado da entrega: PRs, merge, deploy |
| `oxe-cc prd lint` | rastreabilidade do `.oxe/PRD.md`: história sem critério, critério sem história, referência a A*/R* inexistente, métrica sem meta |
| `oxe-cc rfc new --title "…" [--phase Fn]` · `rfc accept <RFC-…>` · `rfc reject <RFC-…> --reason "…"` · `rfc list` | proposta técnica antes do plano de uma fase de risco; o accept exige as perguntas em aberto respondidas e registra a decisão (ADR) com as alternativas recusadas |
| `oxe-cc docs publish [--out <pasta>]` | publica PRD, RFCs, ADRs e SYSTEM-DESIGN em `docs/`. Com `docs_publish` no config, roda também no close da fase, que os inclui no commit |
| `oxe-cc alm status \| push [--stories-only\|--tasks-only] [--dry-run] \| sync [--dry-run] \| move <ref> <etapa> \| link <ref> <chave> \| defect --title "…" --origin <ref> \| queue \| ack <id> [--key <chave>]` | ALM (Jira / Azure DevOps): histórias do PRD e tarefas do plano viram itens sem duplicar; início de tarefa, PR, merge e deploy movem os itens pelo nome do estado; a chave entra no título do PR, nos commits e no branch. Falha do ALM nunca derruba o comando. Com `alm.transport: "mcp"`, as escritas vão para uma fila que o agente executa com as ferramentas MCP da sessão (`queue` / `ack`), sem token |
| `oxe-cc plan amend-test <arquivo> --reason "<CR>" [--by <papel>]` | emenda um teste congelado com a CR que autoriza: confere o rigor, recalcula só o `sha256` dele e mantém as tarefas já concluídas |
| `oxe-cc runtime resume [continue\|reset-task]` | retoma uma tarefa interrompida com a árvore suja: sem argumento só inspeciona (arquivos no escopo, fora dele e sintaxe JSON/TS); `continue` mantém o trabalho, `reset-task` descarta só os arquivos da tarefa |
| `oxe-cc runtime commit-task Tn [--by <agente>] [--skip-verify-if-fresh] [--strict-scope]` | fecha uma tarefa feita fora do executor (subagente, fallback manual) pelo mesmo crivo: escopo, hash dos testes congelados, anti-stub, verify, commit isolado e eventos no ledger |
| `oxe-cc runtime start-task Tn [--by <agente>]` | registra que alguém de fora do executor começou a tarefa (`TaskStarted`, `in_progress`), para o `resume` saber de quem é a árvore suja |
| `oxe-cc runtime pre-push` | recusa o push quando há um diretório `tests/acceptance/parked-*` rastreado pelo Git; é o que o hook de `oxe-cc guards install` chama |
| `oxe-cc runtime program init\|start\|close\|status` | programa por fases a partir do ROADMAP |
| `oxe-cc runtime feedback\|signoff\|dossier` | change requests, sign-off de UAT e dossiê vivo da fase |
| `oxe-cc runtime execute --budget-turns N --checkpoint-commits` | executa com teto de turnos e checkpoint por tarefa |
| `oxe-cc runtime ci --attach <run>` | anexa um run de CI à fase (gate `kind: ci`) |
| `oxe-cc runtime scorecard [--since <data>]` | mede a maturidade a partir dos registros do runtime |
| `oxe-cc runtime execute --parallel-mutating --checkpoint-commits` | roda ao mesmo tempo as tarefas de uma onda com escopos disjuntos, cada uma numa worktree; integra só os arquivos do escopo, verifica de novo e commita uma por vez (`parallel.max`, `deps_strategy`) |
| `oxe-cc runtime execute --json` | uma linha NDJSON por evento de tarefa (`task`, `attempt`, `status`, `cost_usd`, `failed_segment`); a última linha é o resultado |
| `oxe-cc … --plain` | saída ASCII (OK/FAIL/BLOCKED), sem banner nem box drawing; é o padrão quando o stdout não é um TTY (`OXE_PLAIN=0` desliga) |
| `oxe-cc status --full` | mostra próximo passo, coverage matrix e active run |
| `oxe-cc status --json` | saída estruturada para hosts e CI |
| `oxe-cc map --json` | catálogo dos artefatos existentes e lazy |
| `oxe-cc context build\|inspect` | produz ou inspeciona context packs |
| `oxe-cc events --tail 50 --json` | lê eventos operacionais incrementalmente |
| `oxe-cc dashboard` | inicia a interface web local |
| `oxe-cc runtime ...` | controla compile, execute, verify, gates, recovery e promotion |
| `oxe-cc update` | atualiza os artefatos gerenciados |
| `oxe-cc uninstall` | remove integrações e, conforme flags, o núcleo |

Ajuda completa:

```bash
npx oxe-cc@latest --help
```

---

## SDK para automação

O mesmo núcleo pode ser consumido programaticamente:

```js
const oxe = require('oxe-cc');

const health = oxe.runDoctorChecks({ projectRoot: process.cwd() });
const plan = oxe.parsePlan(planMarkdown);
const spec = oxe.parseSpec(specMarkdown);

if (!health.ok || !oxe.validateDecisionFidelity(discussMarkdown, planMarkdown).ok) {
  process.exitCode = 1;
}
```

O SDK também expõe bridges operacionais para runtime, gates, verificação, promotion e recovery. Tipos: [index.d.ts](lib/sdk/index.d.ts) · fonte das declarações: [index.types.ts](lib/sdk/index.types.ts) · [documentação do SDK](lib/sdk/README.md).

---

## Uso em equipe

Uma adoção saudável costuma seguir três estágios:

1. **Individual:** `/oxe-quick`, ciclo Standard e `status --full`.
2. **Equipe:** profiles compartilhados, sessões, revisão de SPEC/PLAN e dashboard.
3. **Governado:** runtime-first, gates formais, CI, evidências de release e promotion controlada.

Métricas úteis para acompanhar a adoção:

| Dimensão | Métrica recomendada | Interpretação |
|---|---|---|
| Fluxo | ciclos que terminam em `verify_complete` | mede fechamento, não apenas início |
| Requisitos | critérios A* com evidência | revela cobertura real da entrega |
| Planejamento | tarefas com comando de verificação | mede executabilidade do plano |
| Qualidade | gaps e riscos residuais por ciclo | mostra onde o método ainda é frágil |
| Operação | retries, gates e recoveries por run | indica instabilidade ou políticas excessivas |
| Aprendizado | lições reutilizadas em ciclos posteriores | mede memória útil, não volume de documentação |
| Eficiência | tempo por gate e por onda | ajuda a localizar gargalos sem premiar pressa |

Não use quantidade de prompts, agentes ou linhas geradas como métrica isolada de sucesso. O objetivo é reduzir retrabalho e aumentar confiança na entrega.

Guias: [caminho feliz](docs/HAPPY-PATH.md) · [adoção por papéis](docs/ROLES.md) · [adoção em equipe](docs/TEAM-ADOPTION.md) · [walkthrough](docs/WALKTHROUGH.md) · [playbook de incidentes](docs/INCIDENT-PLAYBOOK.md).

---

## Desenvolvimento e qualidade do próprio OXE

```bash
git clone https://github.com/propagno/oxe-build.git
cd oxe-build
npm ci
npm test
```

O repositório usa um único lockfile e npm workspaces para raiz, runtime e extensão.

Gates principais:

```bash
npm run lint
npm run format:check
npm run test:sdk-types
npm run test:coverage
npm run test:packed-consumer
npm run test:vscode-ext
npm audit
npm run scan:assets
npm run build:vscode-ext
npm run release:manifest
npm run release:pack-check
npm run quality:report
```

O consumidor empacotado instala o tarball em um projeto temporário limpo e valida CLI, SDK, runtime e TypeScript. O teste da extensão ativa os 13 participantes em um VS Code Extension Host real. O ratchet de cobertura impede regressão dos pisos globais e dos módulos críticos.

O pipeline de release (`.github/workflows/release.yml`) roda no push de uma tag `v*.*.*`. Ele usa GitHub Actions fixadas por SHA, valida a correspondência entre a tag e a versão, produz o VSIX e cria a GitHub Release. Depois, o job `publish-npm` publica no npm com provenance, e só roda com a aprovação do ambiente `npm-release`. Tag e GitHub Release não garantem que a versão está no npm: a 1.21.0 e a 1.21.2 têm as duas coisas e nunca foram publicadas. O que vale é a tabela [Versões publicadas](#versões-publicadas).

### Versões publicadas

Conferido em 30/11/2026 com `npm view oxe-cc versions`, `git tag` e `gh release list`. Só as versões com ✓ na coluna npm podem ser instaladas (`npx oxe-cc@<versão>`). O CHANGELOG marca com **Distribuição** cada versão que não chegou ao npm.

| Versão | npm | Tag | GitHub Release | Observação |
|---|:---:|:---:|:---:|---|
| 1.23.2 | — | — | — | em preparação na branch `release/1.23.2` |
| 1.23.1 | ✓ `latest` | ✓ | ✓ | atual; publicada à mão em 30/11 (sem provenance), pois o `publish-npm` do CI pediu OTP |
| 1.23.0 | ✓ | ✓ | ✓ | publicada à mão em 29/11 (sem provenance), pois o `publish-npm` do CI pediu OTP |
| 1.22.2 | ✓ | ✓ | ✓ | |
| 1.22.1 | — | — | — | interna, entrou na 1.22.2 |
| 1.22.0 | ✓ | ✓ | ✓ | |
| 1.21.2 | — | ✓ | ✓ | não publicada no npm |
| 1.21.1 | ✓ | ✓ | ✓ | |
| 1.21.0 | — | ✓ | ✓ | não publicada no npm (consolida 1.19 e 1.20, que também não saíram) |
| 1.17.0 – 1.18.0 | — | — | — | internas |
| 1.16.0 | ✓ | ✓ | ✓ | |
| 1.15.0 | — | — | — | interna |
| 1.14.0 | ✓ | — | — | |
| 1.13.0 | — | — | — | interna |
| 1.10.0 – 1.12.0 | ✓ | — | — | |
| 1.9.1 | ✓ | — | — | a 1.9.0 não saiu |
| 1.8.0 · 1.8.3 | ✓ | ✓ | — | 1.8.1 e 1.8.2 só como tag |
| 1.0.0 – 1.7.0 | ✓ (exceto 1.1.0 e 1.2.0) | 1.3.0 e 1.7.0 | — | |
| 0.3.0 – 0.9.3 | ✓ (exceto 0.4.x, 0.6.1, 0.6.3 e 0.8.0) | — | — | |

---

## Solução de problemas

| Sintoma | Diagnóstico sugerido |
|---|---|
| Não sei qual é o próximo passo | `npx oxe-cc status --full` |
| Workflows ausentes ou incoerentes | `npx oxe-cc doctor` |
| Comandos não aparecem no Cursor | confira `~/.cursor/commands/` e reinicie a IDE |
| Prompts não aparecem no Copilot | habilite `"chat.promptFiles": true` e confira `.github/prompts/` |
| Copilot CLI não atualizou skills | execute `/skills reload` |
| Gemini não atualizou comandos | execute `/commands reload` |
| Context pack está stale | `oxe-cc context build --workflow <slug>` |
| Execute falha repetidamente | `/oxe-execute --deep-diagnosis` |
| Runtime interrompido | `oxe-cc runtime recover` |
| `npx` usa uma versão antiga | `npx clear-npx-cache` e repita com `@latest` |

---

## Documentação complementar

- [Quickstart](QUICKSTART.md)
- [Caminho feliz (só a trilha recomendada)](docs/HAPPY-PATH.md)
- [Walkthrough completo](docs/WALKTHROUGH.md)
- [Papéis e responsabilidades](docs/ROLES.md)
- [Adoção em equipe](docs/TEAM-ADOPTION.md)
- [Matriz de cenários do runtime](docs/RUNTIME-SMOKE-MATRIX.md)
- [Quality gates](docs/QUALITY-GATES.md)
- [Release readiness](docs/RELEASE-READINESS.md)
- [SDK](lib/sdk/README.md)
- [Workflows canônicos](oxe/workflows/)
- [Referência brownfield](oxe/workflows/references/legacy-brownfield.md)

---

## Princípios de uso

1. Comece por `/oxe`; aumente a estrutura apenas quando o risco exigir.
2. Trate `.oxe/` como estado do trabalho, não como documentação decorativa.
3. Defina como verificar antes de implementar.
4. Prefira runtime-first para `execute` e `verify`.
5. Não encerre um ciclo sem evidência ou risco residual explícito.
6. Use agentes por domínio e por demanda; não por disponibilidade.
7. Faça o próximo ciclo aprender com o anterior.

---

## Licença

[MIT](LICENSE)
