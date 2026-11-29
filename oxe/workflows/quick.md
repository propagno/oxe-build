# OXE — Workflow: quick

<objective>
Registrar trabalho **rápido a médio** sem SPEC/PLAN completos: objetivo claro, passos curtos e uma verificação. Saída principal: **`.oxe/QUICK.md`** + atualização de **`.oxe/STATE.md`**.

Quando o trabalho envolve **2 ou mais domínios distintos** (ex.: backend + frontend, DB + API, CLI + UI), aplicar também o conceito de **Plan-Driven Dynamic Agents — lean**: agentes focados derivados dos passos do QUICK.md, criados para esta demanda específica, sem reutilização entre demandas. O modo com agentes cria também **`.oxe/quick-agents.json`**.

Usar quando: correção pontual, refactor local, feature pequena ou protótipo que **não** justifica critérios de aceite completos.
</objective>

<caminho_curto>
## Caminho curto (padrão) — nenhum passo é opcional
Use este caminho quando o pedido cabe em um domínio e em poucos arquivos (correção pontual, ajuste local). Não leia o resto deste arquivo nesse caso. O quick sem estes comandos não deixa registro nem trailer: implementar e commitar à mão **não** é um quick.

1. `oxe-cc quick <KEY> "<objetivo em uma frase>"` — `<KEY>` é a chave do card, do CR ou um rótulo curto (`QK-01`). Abre o registro e diz os trailers.
2. Implemente. Mudou comportamento: inclua ou ajuste um teste. Não toque em teste de aceite congelado.
3. `oxe-cc quick commit -m "<tipo>: <resumo>" --all` — o CLI commita com `OXE-Quick`. (Commit é local; não precisa de outro OK além do pedido do quick.)
4. `oxe-cc quick done --verify "<comando da suíte>"` — o CLI roda a verificação e só fecha com ela verde. Vermelha: corrija e repita o passo 3 e este. Onde a política proíbe testes locais (só CI), a evidência é o CI: faça push e use `oxe-cc quick done --ci <run-id|#PR|url>` — só fecha com todos os jobs/checks verdes no mesmo SHA do HEAD da branch (os dois juntos valem as duas evidências).
5. Responda em até 6 linhas: objetivo, o que mudou, a verificação (comando e resultado) e o próximo passo de `oxe-cc status --json`.

**Vários cards num PR (stack):** com um quick aberto, `oxe-cc quick open <KEY2> "<objetivo>"` (ou `quick <KEY2> …` na mesma branch) põe outro card no stack da branch e o torna ativo; `quick switch <KEY>` troca o ativo e `quick list --stack` mostra o stack. `quick commit` vai para o card citado no assunto (sem chave: o ativo); um commit por card — citar dois cards abertos ou um card fora do stack é recusado. `quick done <KEY>` fecha um card; `quick promote` abre um PR com uma linha `Fecha <KEY>` por card (`--partial <KEY>` deixa só aquele como `Parte de`).
Passe ao fluxo completo abaixo (QUICK.md com passos, agentes PDDA) só quando houver 2 ou mais domínios, 5 ou mais passos ou a flag `--agents`. Mais de 8 arquivos, contrato público ou segurança: pare e recomende `/oxe-spec`.
</caminho_curto>

<context>
- Aplicar `oxe/workflows/references/reasoning-planning.md` em modo lean. Mesmo sem plano formal completo, o quick deve explicitar objetivo, validação, riscos e condição de promoção.
- Seguir `oxe/workflows/references/flow-robustness-contract.md`. Quick continua leve, mas não pode fingir que existe plano formal quando ele não existe.
- Resolver `active_session` conforme `oxe/workflows/references/session-path-resolution.md`. Com sessão ativa, `QUICK.md` e `quick-agents.json` vivem em `.oxe/<active_session>/plan/`; sem sessão ativa, manter `.oxe/`.
- Ler `.oxe/STATE.md` e, se existirem, `OVERVIEW.md` e `STACK.md` em `.oxe/codebase/` para não contradizer o repo.
- Não apagar `SPEC.md` / `PLAN.md` se existirem; este fluxo é paralelo ou temporário.
- **Blueprint plan-agent:** este fluxo **não** reutiliza papéis (`role` / `scope`) de **`.oxe/plan-agents.json`**. Se existir `plan-agents.json` com **`oxePlanAgentsSchema: 2`** e `lifecycle.status` **não** for já `invalidated`, **invalidar** o blueprint após criar/substituir **`QUICK.md`**: `lifecycle: { "status": "invalidated", "since": "<ISO>", "invalidatedBy": "quick", "invalidatedReason": "oxe-quick substitui trilha focada do blueprint" }`. Actualizar **`.oxe/STATE.md`** — secção **Blueprint de agentes (sessão)**: **lifecycle_status** → `invalidated`, nota "invalidado por quick". Não escrever novas mensagens em **`.oxe/plan-agent-messages/`** para o `runId` invalidado.
- **Quick-agents anterior:** se existir **`.oxe/quick-agents.json`** com `status` diferente de `done` ou `invalidated`, invalidá-lo antes de criar o novo (`status: "invalidated", "since": "<ISO>", "reason": "novo quick iniciado"`).
</context>

<plan_driven_dynamic_agents_lean>
## Plan-Driven Dynamic Agents — lean (integrado ao Quick)

### Os três princípios que guiam este modo

**1. Spec-Driven Design**
O campo `## Objetivo` de **`QUICK.md`** é a **minispec**: define o que pode ser construído, os limites do escopo e o critério de "pronto" (bloco `## Verificar`). Nenhum agente pode adicionar escopo além desse objetivo. A minispec precede e restringe os agentes.

**2. Spec-Driven Development**
Os `## Passos` de **`QUICK.md`** são o **mini-plano**: cada passo é acionável, sequenciado e rastreável ao bloco `## Verificar`. Os agentes são **derivados dos passos** — os passos definem o trabalho; os agentes organizam quem faz o quê. Nunca o contrário.

**3. Plan-Driven Dynamic Agents**
Os agentes são criados **a partir dos passos**, **para esta demanda específica**, e são **invalidados** quando o quick termina ou é superado por um plano completo. Não há reuso de agentes entre demandas distintas. Cada new quick = novos agentes, se aplicável.

### Quando ativar PDDA no Quick

Ativar quando **qualquer** condição for verdadeira:
- Os passos tocam **2 ou mais domínios distintos** (ex.: API e UI, DB e cache, backend e CLI)
- O usuário pede explicitamente com `--agents`
- Há **5 ou mais passos** que se agrupam naturalmente em responsabilidades diferentes

**Não** ativar quando: todos os passos ficam no mesmo módulo ou camada, há ≤ 3 passos, ou o trabalho é puramente de conteúdo (docs, config).

**Se precisar de mais de 3 agentes:** o trabalho não é mais "quick" → promover para **`/oxe-plan-agent`**.

### Formato dos agentes no QUICK.md

Cada passo recebe uma anotação de agente (`<!-- agente: id -->`). Uma seção `## Agentes dinâmicos` é adicionada:

```markdown
## Agentes dinâmicos (lean PDDA)
> Derivados dos passos deste QUICK.md — spec-driven (objetivo restringe escopo) e plan-driven (passos definem tarefas).
> Criados para **esta demanda**. Invalidados ao promover para spec/plan ou ao iniciar novo quick.

| ID | Papel nesta demanda | Passos | Persona |
|----|---------------------|--------|---------|
| auth-backend | Especialista em JWT e middleware Express para este quick | 1–3 | executor |
| login-ui | Especialista em integração do formulário de login React | 4–5 | ui-specialist |
```

**Regras de desenho:**
- **`role`** deve ser específico ao domínio da demanda: não "Backend Developer" genérico, mas "Especialista em JWT para autenticação neste quick"
- **`persona`** usa as personas disponíveis: `executor`, `planner`, `verifier`, `researcher`, `debugger`, `architect`, `ui-specialist`, `db-specialist`
- Cada agente cobre steps **contíguos ou logicamente agrupados** (não intercalar responsabilidades)
- Máximo **3 agentes** por quick

### Arquivo `.oxe/quick-agents.json`

Criar junto ao QUICK.md quando PDDA estiver ativo (usar como base `oxe/templates/quick-agents.template.json`):

```json
{
  "oxeQuickAgentsSchema": 1,
  "quickId": "quick-<YYYY-MM-DD>-<6hex>",
  "quickRef": ".oxe/QUICK.md",
  "status": "active",
  "since": "<ISO agora>",
  "agents": [
    {
      "id": "auth-backend",
      "role": "Especialista em JWT e middleware Express para este quick",
      "persona": "executor",
      "steps": [1, 2, 3],
      "focus": "Implementar signing/verification de JWT e middleware de auth"
    },
    {
      "id": "login-ui",
      "role": "Especialista em integração do formulário de login React",
      "persona": "ui-specialist",
      "steps": [4, 5],
      "focus": "Integrar token JWT no componente Login e feedback de erro"
    }
  ]
}
```

**Lifecycle de `status`:** `active` → `done` (verify concluído com sucesso) | `invalidated` (novo quick/plan/plan-agent iniciado)

### Como `/oxe-execute` usa quick-agents

Quando **`quick-agents.json`** tiver `status: active` e QUICK.md existir:
- `/oxe-execute` adota o `role` e `persona` de cada agente para os steps atribuídos
- Cada agente trabalha **somente** nos steps listados em `steps[]`
- Não há protocolo de handoff entre agentes (lean: sem `.oxe/plan-agent-messages/`)
- Ao concluir todos os steps: sugerir `/oxe-verify` e marcar `quick-agents.json` → `status: done`

### Invalidação de quick-agents

| Evento | Ação sobre `quick-agents.json` |
|--------|-------------------------------|
| Novo `/oxe-quick` iniciado | `status: "invalidated"`, `reason: "novo quick"` |
| `/oxe-plan` ou `/oxe-plan-agent` chamado | `status: "invalidated"`, `reason: "promovido a plano"` |
| `/oxe-verify` confirma sucesso total | `status: "done"` |
| Invalidação manual pelo usuário | `status: "invalidated"`, `reason: "manual"` |
</plan_driven_dynamic_agents_lean>

## Perfil fast (modo trivial)

Uso **sem** novo slash: é o mesmo `/oxe-quick` com redação mínima.

- **Objetivo** — uma frase no `.oxe/QUICK.md`.
- **Passos** — lista numerada, **máximo 10**; cada passo acionável numa linha.
- **Verificar** — um comando de terminal **ou** checklist manual explícito.
- **Agentes dinâmicos** — seção opcional quando PDDA estiver ativo (ver acima).
- **Promover para spec/plan?** — preencher sempre; se qualquer gatilho abaixo for verdadeiro, resposta **sim** e parar de acumular trabalho no QUICK — passar a **`/oxe-spec`** (e depois discuss/plan conforme config).
- **Confiança formal do plano:** se ainda não houver `PLAN.md`, declarar explicitamente no QUICK que **não houve plano formal**; não inventar percentagem de confiança aqui.

O perfil fast **não** é uma segunda trilha: continua sujeito à mesma promoção obrigatória quando o trabalho deixa de ser trivial.

## Quando promover para spec + plan (obrigatório declarar no QUICK.md)

Promova **nesta sessão ou na próxima** se **qualquer** condição for verdadeira:

- Mais de **~8 arquivos** tocados ou previstos.
- Mudança de **contrato público** (API HTTP, schema de dados exposto, eventos, SDK).
- **Segurança**, **dados pessoais**, **auth** ou **conformidade** envolvidos.
- O próprio quick ficar com **mais de 10 passos** — dividir ou passar a SPEC.
- PDDA lean precisaria de **mais de 3 agentes** — promover para **`/oxe-plan-agent`**.

No final de **`.oxe/QUICK.md`**, mantenha a linha:

- **Promover para spec/plan?** `sim` | `não` + **uma linha** com o critério que aplicou.

Se **sim**, o próximo passo recomendado no chat é **`/oxe-spec`** (depois discuss/plan conforme config).

<process>
0. **Git safety check (pré-execução):** antes de criar ou substituir QUICK.md, verificar `git status` do projeto (se `.git` existir). Se houver mudanças não commitadas **não relacionadas** ao objetivo deste quick, alertar: *"Existem mudanças não commitadas. Quer commitar antes de começar este quick?"* — não bloquear a execução, apenas perguntar. Prosseguir se o usuário confirmar ou se não houver git.
1. Garantir `.oxe/` (usar template de STATE só se `STATE.md` não existir). Verificar `OBSERVATIONS.md` do escopo resolvido — se houver entradas `pendente` com impacto `all`, registrar como restrições nos **Passos** ou no **Contexto** do QUICK.md antes de finalizar; marcar as OBS como `incorporada → quick (data)`.
2. Avaliar se PDDA lean se aplica (ver `<plan_driven_dynamic_agents_lean>` — domínios distintos, 5+ passos, ou flag `--agents`).
3. **Abrir o quick pelo CLI** (registro verificável, G9): `oxe-cc quick <KEY> "<objetivo>"` — ou `oxe-cc quick --from-card <KEY>` para pré-popular automaticamente o objetivo a partir de `.oxe/alm/refine/<KEY>.json` / `.oxe/alm/specs/<KEY>.md` (sem ALM, `oxe-cc quick "<objetivo>"`; adicione `--no-alm` em execuções paralelas). Ele grava `.oxe/quick/<id>.json`, escreve o cabeçalho do **`QUICK.md`** com o objetivo e diz os trailers dos commits (`OXE-Quick`, `OXE-Card`). Com ALM e `--apply`, o card recebe a minispec e vai para "em desenvolvimento" (só de uma coluna anterior). Sem `oxe-cc` disponível, declarar **fallback legado** e seguir só com o QUICK.md. Depois completar o **`QUICK.md`** com:
   - **Objetivo** — uma frase. *(Esta é a minispec: restringe o escopo de todos os agentes e passos.)*
   - **Contexto** — 2–5 bullets (arquivos/pastas já vistos).
   - **Passos** — lista numerada, **máximo 10** passos acionáveis; se PDDA ativo, anotar `<!-- agente: id -->` em cada passo.
   - **Agentes dinâmicos** *(somente se PDDA ativo)* — tabela com ID, papel, steps, persona.
   - **Verificar** — pelo menos um: comando de terminal (ex.: `npm test`) **ou** checklist manual explícito. *(Este é o critério de aceite da minispec.)*
   - **Promover para spec/plan?** — conforme seção acima.
   - **Plano formal existente?** — `não`; usar `sim` apenas se este quick estiver ancorado a um `PLAN.md` já aprovado no mesmo escopo.
   - **Scope check (inline):** durante a implementação, ao fim de cada passo, verificar se algum critério de promoção foi atingido (>8 arquivos, contrato público, segurança, >10 passos). Se sim, pausar e apresentar: *"O escopo deste quick cresceu: [critério atingido]. Recomendar promoção para /oxe-spec. Continuar mesmo assim?"*
4. Se PDDA ativo, criar **`quick-agents.json`** no escopo resolvido usando `oxe/templates/quick-agents.template.json`:
   - Gerar `quickId` novo (`quick-<YYYY-MM-DD>-<6hex>`).
   - `status: "active"`, `since: "<ISO agora>"`.
   - Preencher `agents[]` derivando de cada grupo de passos do QUICK.md.
5. Se existir **`.oxe/plan-agents.json`** com schema 2 e lifecycle ainda não `invalidated`, aplicar a invalidação descrita em **context** (actualizar JSON + **STATE.md** — blueprint de agentes).
6. Se existir **`.oxe/quick-agents.json`** anterior com `status` não-terminal, invalidá-lo (ver **context**).
7. **Estado (`STATE.md`):** não edite manualmente os blocos gerenciados/projetados pelo runtime em `.oxe/STATE.md` — o próprio CLI (`oxe-cc quick` / `oxe-cc quick done` / `oxe-cc status`) já prioriza `.oxe/quick/current.json` sobre fases antigas de `PROGRAM.json`. Apenas em fallback legado (sem CLI) ou quando PDDA lean estiver ativo, registre fora do bloco gerenciado `quick_agents_status: active` e `quick_id: <quickId>`.
8. Responder no chat com resumo em ≤10 linhas, nesta ordem:
   - **Objetivo**
   - **Plano**
   - **Validação**
   - **Riscos / assumptions**
   - **Próximo passo**
   O **Próximo passo** é o do rodapé (`oxe-cc status --json`); com promover = sim, ele é **`/oxe-spec`**. Se o blueprint plan-agent foi invalidado, mencionar que um novo roteiro com agentes sai de `/oxe-plan --agents`.
9. **Commit e fechamento pelo CLI (pós-verify):** nada do quick é commitado à mão (a trava de origem, G11, recusa commit sem origem no PR). Com o OK do usuário para commitar: `oxe-cc quick commit -m "<mensagem>" <arquivos…>` (o CLI acrescenta `OXE-Quick`/`OXE-Card`). Depois `oxe-cc quick done --verify "<comando do Verificar>"`, que **fecha a quick** (o CLI roda a verificação; se falhar, o quick continua aberto; fechada: no modo local, o padrão, os commits do quick já são a entrega e o ciclo fecha; com `delivery.mode: "pr"`, a entrega segue no `/oxe-ship` com `oxe-cc quick promote --open-pr` numa branch ≠ base, e o ciclo só fecha depois do CI/merge e do deploy, quando houver `deploy_env`) e, com ALM, `--apply` comenta os commits e o resultado no card. No PR: `oxe-cc ship check-origin <#PR>`.
</process>

**Ao terminar:** o **Próximo passo** de `oxe-cc status --json` (ver `references/next-step-footer.md`): quick aberta → `oxe-cc quick done --verify "<comando>"`; fechada → ciclo fechado (local) ou `oxe-cc quick promote --open-pr` → `oxe-cc ship status` (pr).

<success_criteria>
- [ ] `.oxe/QUICK.md` existe com objetivo (minispec), passos (mini-plano) e bloco **Verificar** (critério de aceite).
- [ ] `STATE.md` reflete fase `quick_active` e próximo passo coerente.
- [ ] Fica explícito quando **promover** para spec/plan (regra acima + campo no arquivo).
- [ ] Scope creep gate verificado ao fim de cada passo; se critério atingido, pausa apresentada ao usuário.
- [ ] Quick aberto pelo CLI (`.oxe/quick/<id>.json`); commits pelo `oxe-cc quick commit` (com o OK do usuário) e fechamento por `oxe-cc quick done --verify`; nenhum commit sem `OXE-Quick`.
- [ ] Se havia blueprint schema 2 activo, `plan-agents.json` e `STATE.md` reflectem **`invalidated`** por quick.
- [ ] Se PDDA ativo: `quick-agents.json` existe com `status: active`, `quickId` único, agentes com `role` específico à demanda, `steps` alinhados aos passos do QUICK.md; seção `## Agentes dinâmicos` presente no QUICK.md.
- [ ] Se PDDA ativo: máximo 3 agentes; se mais necessário, QUICK.md declara `Promover para spec/plan?: sim` com razão "necessita > 3 agentes".
</success_criteria>
