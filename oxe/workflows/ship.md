# OXE — Workflow: ship (entregar)

<objective>
Levar o trabalho verificado até produção, um passo verde por vez: **PR → CI → merge → deploy → docs → fechar o ciclo** (com programa por fases, fechar a fase). Cada passo só avança quando o anterior está verde; quando não está, pare e explique o que falta.

`--local` mantém o comportamento antigo: um commit local com a mensagem gerada de SPEC, PLAN e VERIFY.
`--defect "…"` registra um defeito encontrado depois da entrega.
</objective>

<flags>
- `--local` — só o commit local (Passo L). Admite também `--message "…"`, `--amend`, `--dry-run` e `--no-checks`.
- `--defect "título" --origin US-n|Fn-Tn` — defeito depois do deploy (Passo X).
- `--env <ambiente>` — ambiente do deploy (padrão: `delivery.deploy_env` do config).
- `--verify-first` — rodar `/oxe-verify` antes, se o verify ainda não passou.
</flags>

<context>
- O estado da entrega vem de `oxe-cc ship status --json`: PRs abertos e com merge, deploys anexados e o próximo passo. Releia depois de cada passo.
- O modo vem do config: `delivery: { "mode": "pr", "deploy_env": "staging" }` ou `delivery: { "mode": "local" }`. Sem `delivery.mode: "pr"`, o motor trata como local (commit local, Passo L). Sem a chave `delivery`, pergunte uma vez no Passo 0.
- Com programa (`.oxe/program/PROGRAM.json`), o ciclo fecha em `oxe-cc runtime program close`. Sem programa (quick ou spec de fase única), **não** rode `program close` (ele falha sem programa): o ciclo fecha depois do merge, do deploy anexado (quando houver) e dos docs.
- O OXE **nunca** faz deploy, tag, release ou publicação: isso fica com quem é dono. Ele abre o PR, acompanha e registra as evidências.
- Com ALM configurado, a chave do item vai no título do PR, nos commits e no branch, e os itens andam sozinhos (PR → em revisão, merge, deploy → lançado). Com `alm.transport: "mcp"`, rode `oxe-cc alm queue` depois de cada passo.
- Comandos que mudam o remoto (push, abrir PR, merge) só com o OK explícito do usuário.
</context>

<process>

### Passo 0 — Pré-voo
1. `oxe-cc ship status --json`. Sem fase verificada (verify verde), pare e indique `/oxe-verify` (ou rode-o com `--verify-first`).
1a. **Modo de entrega (primeira entrega sem `delivery` no `.oxe/config.json`):** pergunte uma vez, com a recomendada. Recomende **PR** quando `git remote get-url origin` aponta para o GitHub e `gh auth status` passa; senão recomende **local**. Pergunte também o ambiente de deploy, se houver (vira `deploy_env`). Grave a resposta em `.oxe/config.json`: `"delivery": { "mode": "pr", "deploy_env": "<env>" }` (sem `deploy_env` quando não houver ambiente) ou `"delivery": { "mode": "local" }`. Não pergunte de novo nas próximas entregas; `--local` numa entrega não muda o config.
2. Critérios manuais pendentes → `oxe-cc runtime signoff --criteria A<n> --by <quem> --evidence …`. Dossiê da fase → `oxe-cc runtime dossier`.
3. `git status --short`: mudança fora do escopo do plano para a entrega e vira pergunta ao usuário.

### Passo 1 — PR
- Para cada tarefa de um plano (`PLAN.json`) a promover: `oxe-cc runtime promote T<n> --base main --open-pr`. O título leva a chave do ALM, e o PR roda as checagens de integração. Quando há colisão de migrações sequenciais ou pinos de versão declarados em `sync.version_pins`, o promote dispara `oxe-cc sync` (também executável manualmente com `oxe-cc sync --apply`) para renumerar e sincronizar os pinos atomicamente antes do push.
- Para entregar um **`/oxe-quick`** (sem `PLAN.json`): `oxe-cc quick promote --open-pr` (use `--dry-run` para revisar antes; base: `--base <branch>`, `delivery.base` ou o padrão do remoto; numa branch ≠ base). O PR do quick segue o Passo 2 (CI e merge em `oxe-cc ship status`) antes de fechar. Ele roda `ship check-origin`, faz push da branch atual e abre o PR já com `Fecha <KEY>` (quando houver card ALM) e o resumo de verificação no corpo.
- Mostre a URL. A falha de promoção vem com o motivo: corrija e promova de novo; não force.

### Passo 2 — CI e merge
- Rode `oxe-cc ship status` até o PR aparecer com merge. Ele classifica o CI de cada PR:
  - **falha conhecida:** o teste bate com `oxe-cc ship known-failure add "<teste>" --item <chave>` e o item segue aberto. Rode a sugestão (`gh run rerun <id> --failed`); não é regressão.
  - **vermelho:** leia o log (`gh run view <id> --log-failed`) e volte ao `/oxe-execute --debug` com o motivo.
  - Não faça merge com CI vermelho. Registre a falha conhecida com `--pr <n do conserto>`: ela fica no repositório (todas as worktrees) e expira sozinha quando esse PR é mergeado (`oxe-cc ship known-failure prune`).
- PR fora de fase, de um card ou o repositório inteiro: `oxe-cc ship status --pr <n>` · `--card <KEY>` · `--repo` (com os rótulos do trem); `--comment --apply` põe o veredito no PR, onde o trem e a CI leem.
- Antes do merge: `oxe-cc ship check-origin <#PR>`. Todo commit vem do `runtime execute` (`OXE-Task`) ou de um quick registrado (`OXE-Quick`); as isenções são só as de `origin.exempt`.
- O merge é do usuário ou do trem de merge do repositório. O OXE detecta o merge (`gh pr view`) e registra.
- **Trem de merge serial:** `oxe-cc ship queue <pr>` mostra o plano; com `--apply` ele executa os passos em sequência. Primeiro confere o CI no head exato do PR: todo check concluído e verde (skipped e neutral contam como verdes). Depois marca o pr:ready (`scripts/pr-ready.mjs <pr>`, `ship.merge_train.ready_cmd` ou o rótulo `pr:ready`). Em seguida põe o rótulo da fila, numa chamada separada, porque o hook do repositório lê a linha de comando inteira. Por fim acorda o trem (`wake_cmd` ou `gh workflow run <workflow>`). Se o trem ejetar o PR, ele empurra um "Merge branch 'main' into …" para a branch; o `ship status` mostra "ejetado pelo trem" e `oxe-cc ship requeue <pr> --apply` avança a branch local com `git merge --ff-only`, confere o CI no head novo e reenfileira. Se a branch local tiver commits que o remoto não tem, ele recusa: aqui não há rebase nem force. Para um PR empilhado, use `oxe-cc ship stack <pr> --after <base>` ou `ship queue <pr> --after <base>`: a fila espera o merge da base, e o `ship status` mostra "#1306 espera #1293".
- **Lanes paralelas:** com várias worktrees abertas para a mesma release, cada lane roda `oxe-cc lanes register` (ou `--files "<glob,...>"`). Antes de enfileirar, rode `oxe-cc lanes conflicts`: ele mescla cada par de branches com `git merge-tree` e mostra os conflitos (sai com 1) e os pares que tocam os mesmos arquivos. Depois de cada `gh workflow run`, rode `oxe-cc lanes ci-dispatched`; ele sai com 3 quando a lane passou de `lanes.ci_budget`.
- **Antes da tag:** rode `oxe-cc release status <versão>`. Ele lista os cards `release-blocker` da versão (`release.blocker_jql`) com o status no Jira, os PRs abertos e mergeados, o CI do head de cada PR aberto, o gate do trem e os follow-ups abertos. Termina com "pronto para a tag" ou "faltam N: …" (sai com 1). Só leitura: a tag continua com quem é dono. Gates e assets são checados à parte, por `oxe-cc release-readiness`.
- Fase com CI exigido no close: `oxe-cc runtime ci --attach <run> --head <sha>`. Para medir retrabalho pós-verify, taxa de CI verde de primeira e roteamento empírico de modelos offline a partir dos registros locais, rode `oxe-cc runtime scorecard --with-ci --with-routing [--json]`.
- Provedores de CI/VCS: `ship status` e `release` usam o `CiAdapter` provider-agnóstico (`github`/`gh`, `gitlab`/`glab`, `azure-devops`/`az` ou `local` 100% offline). A partir da `1.23.0`, `runtime promote` e o preflight de `runtime execute` rodam `reevaluateAgainstBase` automaticamente (avisando em `mechanical_sync`/`contract_drift`, ou bloqueando com `reevaluate.block_on_drift: true`), `oxe-cc doctor --ci-parity` valida checkout limpo + `engines.node` + symlinks POSIX antes do push, e o workflow de release publica no npm em Node 24 (OIDC Trusted Publishing + retry no `npm view`).

### Passo 3 — Deploy
- Depois do merge, e quando houver ambiente: `oxe-cc runtime deploy --attach <env> --version <v> --ref <tag|url> --check "<smoke>"`. Isso só registra e roda as checagens pós-deploy; o deploy em si é de quem é dono.

### Passo 4 — Documentos e fechamento
1. Com `docs_publish` configurado: `oxe-cc docs publish` (PRD, RFCs, ADRs, glossário, SYSTEM-DESIGN).
2. **Com programa:** `oxe-cc runtime program close`: regressão congelada, contratos e commit da fase (exige `--by <papel> --reason "…"` quando combinado com `--by-ci`, `--no-rollback-check` ou `--accept-drift`). Num branch com PR aberto, o close não commita (use um branch separado ou `--force-branch`).
   **Sem programa:** não há `program close`. Com o merge registrado (e o deploy anexado, quando houver ambiente), o ciclo está fechado; atualize `STATE.md` com a entrega (PR, merge, deploy).
3. Com ALM: `oxe-cc alm sync --apply`, que leva os itens a "lançado".
4. **Higiene de worktrees:** o `program close` avalia `worktree.auto_gc` (`"warn"` por padrão; `"prune"` ou `"apply"` opt-in em `.oxe/config.json`). Quando houver worktrees antigos ou `.claude/worktrees/` acumulados, limpe com segurança via `oxe-cc gc-worktrees --merged --apply` (ou `--include-nested --ignore-agent-settings --apply`) — destinos de junctions ativas são protegidos automaticamente (`junction_target_in_use`).

### Passo X — Defeito depois da entrega (`--defect`)
1. Pergunte a reprodução, o impacto e o critério ou a história de origem (uma pergunta por vez, com a recomendada).
1a. **Rode a suíte antes de afirmar qualquer cobertura** (`npm test` ou o Verificar das tarefas de origem) e cite o resultado. No bench (B58), o agente disse "os testes não cobrem" com 3 testes vermelhos na suíte. Use `oxe-cc`, nunca o `npx oxe-cc` sem versão.
2. `oxe-cc alm defect --title "…" --origin <US-n|Fn-Tn> --apply` (com ALM) e `oxe-cc runtime feedback --class defect --summary "…" --criteria A<n> --tasks T<n> --reopen` (sem `--reopen`, apenas vincula a tarefa sem reabri-la para o próximo `/oxe-execute`).
3. **Defeito pequeno → corrija aqui, nesta conversa (via rápida).** Vale quando as três condições valem: o critério afetado já existe na SPEC e o texto dele não muda; a correção cabe em poucos arquivos de uma única fase; nenhum contrato público muda. Nesse caso use `oxe-cc runtime feedback --class defect …` **sem** `--reopen` no passo 2 e siga, sem `/oxe-plan`:
   1. Escreva o teste que **reproduz** o defeito junto dos testes do critério e rode-o: ele tem de ficar **vermelho** agora. Mostre a saída. Se ficar verde, o defeito não foi reproduzido: pare e pergunte.
   2. `oxe-cc quick <CR-n> "<correção em uma linha>"` (abre o registro; os commits levam `OXE-Quick`).
   3. Corrija o código. Não toque em teste de aceite congelado; se a correção exigir mudar um, não é defeito pequeno (vá ao passo 4).
   4. `oxe-cc quick commit -m "fix: <resumo> (<CR-n>)" --all` e `oxe-cc quick done --verify "<comando da suíte>"` — o CLI roda a suíte inteira e só fecha com ela verde.
   5. `oxe-cc runtime feedback resolve <CR-n> --by <quem relatou o defeito> --reason "corrigido em <sha>; teste <arquivo>"`.
   6. Se o CR reabriu uma fase já fechada (`oxe-cc status --json` mostra a fase ativa de novo): `oxe-cc phase close`, que reverifica e fecha num comando. Não mande o usuário rodar `/oxe-verify`.
   Termine com o defeito, o teste (vermelho antes, verde depois), o commit e o CR resolvido.
4. **Defeito que muda critério, contrato ou mais de uma fase:** o próximo passo é `/oxe-plan --replan`, para cobrir o CR com teste de aceite na fase atual ou numa fase nova (ver `references/change-management.md`): um teste que **reproduz** o defeito (vermelho primeiro, com `"resolves": ["CR-…"]`), a tarefa de correção, depois execute e verify.
5. Nunca deixe o defeito sem CR e sem teste.

### Passo L — Commit local (`--local`)
0. **Com programa e `PLAN.json` (o caso comum): rode só `oxe-cc phase close` e relate a saída.** Ele roda o verify, commita cada tarefa pendente com `OXE-Task`, marca done, gera o rascunho do handoff e fecha a fase, sem você fazer nada à mão. Saída 0: fase fechada, siga para o próximo passo que ele indica. Saída 2: só faltam sign-offs humanos — mostre a lista ao usuário e pare (o sign-off é dele; nunca registre em nome dele). Saída 1: mostre os motivos e o "O que fazer" que ele imprime. Não rode os passos 1 a 6 abaixo nesse caso.
1. Verify aprovado, ou `--no-checks` com aviso explícito.
1a. **Com plano (`PLAN.json`):** o código entra por tarefa, nunca num commit único sem trailer. Para cada tarefa ainda sem `done` no `PLAN.json`, rode `oxe-cc runtime commit-task T<n>` (verifica, commita com `OXE-Task` e marca done). Só o que sobrar fora das tarefas (docs, CHANGELOG) segue para o passo 2. Com tudo já commitado por tarefa, pule para o passo 4.
2. Gerar a mensagem de commit a partir de SPEC ou QUICK (objetivo), PLAN (tarefas) e VERIFY (validação): `feat|fix|refactor: <≤ 72 chars>`, com a chave do ALM quando houver (`feat: … (OXE-12)`). Salvar em `.oxe/commit-draft.md`.
3. `git add` do escopo planejado (pare e confirme se houver arquivo fora dele) e `git commit -F .oxe/commit-draft.md`, ou `--amend`.
4. Registrar SHA, assunto, branch e status do verify em `.oxe/commit-record.json`. Com `--dry-run`, só mostre a mensagem e o comando.
5. Falha de hook ou conflito: mantenha o rascunho e mostre o comando que falhou.
6. **Com programa:** feche a fase aqui — `oxe-cc runtime program close` (sign-offs pendentes e drift aparecem na saída; trate-os e rode de novo). Sem programa, o ciclo fecha no commit. Não mande o usuário de volta para `/oxe-verify` se o verify já está verde: se o `program close` disser "verify não concluído", siga o comando que ele indica (normalmente `runtime commit-task T<n>`).
</process>

<success_criteria>
- [ ] Cada passo avançou só com o anterior verde, e a pergunta ao usuário veio antes de qualquer push, PR ou merge.
- [ ] PR com a chave do ALM (quando houver), CI verde, merge registrado e deploy anexado com as checagens.
- [ ] Modo de entrega perguntado uma vez e gravado em `delivery` no `.oxe/config.json` (quando faltava).
- [ ] Com programa, a fase foi fechada (`program close`); sem programa, o ciclo fechou após merge/deploy/docs sem `program close`. Docs publicados quando configurados e itens do ALM em "lançado".
- [ ] `--defect`: item no ALM ligado à origem e CR aberto; próximo passo é `/oxe-plan --replan`.
- [ ] Terminou com o **Próximo passo** de `oxe-cc status --json` (ver `references/next-step-footer.md`).
</success_criteria>
