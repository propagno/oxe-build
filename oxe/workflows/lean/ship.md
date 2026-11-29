# OXE — Workflow: ship (enxuto)

Variante para `profile: "lean"` ou `plan_ceremony: "lean"` em `.oxe/config.json`. Substitui `oxe/workflows/ship.md`: não leia o arquivo completo, exceto no último passo abaixo.

<objective>
Levar a fase verificada à entrega, um passo verde por vez: commit local ou PR → CI → merge → deploy registrado → fase fechada. Quando um passo não está verde, pare e diga o que falta.
</objective>

<flags>
- `--local` — só o commit local da fase.
- `--defect "título" --origin <US-n|Fn-Tn>` — defeito depois da entrega.
- `--env <ambiente>` — ambiente do deploy (padrão: `delivery.deploy_env`).
</flags>

<context>
- O estado da entrega vem de `oxe-cc ship status --json` (PRs, merges, deploys anexados, próximo passo). Releia depois de cada passo.
- O modo vem de `delivery.mode` no `.oxe/config.json` (`"pr"` ou `"local"`). Sem a chave, pergunte uma vez, com a recomendada (PR quando o remoto é GitHub e `gh auth status` passa), e grave a resposta.
- O OXE nunca faz deploy, tag, release ou publicação; ele abre o PR, acompanha e registra.
- Push, abrir PR e merge só com o OK explícito do usuário. Sign-off e exceções (`--accept-*`, `--force`, `--no-rollback-check`) são dele; nunca rode em nome dele.
- Use `oxe-cc`, nunca `npx oxe-cc` sem versão.
</context>

<process>
1. **Local (`--local` ou `delivery.mode: "local"`), com programa:** rode `oxe-cc phase close` e relate a saída. `0`: fase fechada, siga o próximo passo que ele indica. `2`: só faltam sign-offs humanos; mostre a lista com o comando e pare. `1`: mostre os motivos e o "O que fazer" que ele imprime. Sem programa: commit pelo `oxe-cc quick commit` do quick aberto.
2. **PR:** `oxe-cc ship status --json`; sem verify verde, pare e indique `/oxe-verify`.
   - Tarefas de um `PLAN.json`: `oxe-cc runtime promote T<n> --base main --open-pr`. Um quick: `oxe-cc quick promote --open-pr` (`--dry-run` antes; `--body-file <md>` acrescenta evidências ao corpo).
   - Antes do merge: `oxe-cc ship check-origin <#PR>`. Todo commit vem de uma tarefa (`OXE-Task`) ou de um quick registrado (`OXE-Quick`).
   - CI: `oxe-cc ship status` classifica cada PR. Falha conhecida → a sugestão dele (`gh run rerun <id> --failed`). Vermelho → leia o log (`gh run view <id> --log-failed`) e volte ao `/oxe-execute`. Nunca merge com CI vermelho; o merge é do usuário ou do trem.
   - Trem de merge serial: `oxe-cc ship queue <pr> [--after <base>]` mostra o plano: CI verde no head, pr:ready, rótulo da fila (numa chamada separada) e o acordar do trem; `--apply` executa. Se o trem ejetar o PR, `oxe-cc ship requeue <pr> --apply` faz o fast-forward da branch local e reenfileira, mas recusa se houver commits locais que não estão no remoto (sem rebase nem force).
3. **Deploy (quando houver ambiente):** `oxe-cc runtime deploy --attach <env> --version <v> --ref <tag|url> --check "<smoke>"` — só registra e roda as checagens.
4. **Fechar:** com programa, `oxe-cc phase close` (ou `oxe-cc runtime program close`) depois do merge; com ALM, `oxe-cc alm sync --apply`. Sem programa, o ciclo fecha com o merge registrado.
5. **Defeito (`--defect`):** rode a suíte antes de afirmar cobertura. `oxe-cc runtime feedback --class defect --summary "…" --criteria A<n>` (com ALM, também `oxe-cc alm defect … --apply`). Defeito pequeno (critério existente, poucos arquivos, nenhum contrato muda): escreva o teste que o reproduz e mostre-o vermelho; `oxe-cc quick <CR-n> "<correção>"`; corrija; `oxe-cc quick commit -m "fix: … (<CR-n>)" --all`; `oxe-cc quick done --verify "<suíte>"`; `oxe-cc runtime feedback resolve <CR-n> --by <quem relatou> --reason "corrigido em <sha>"`. Defeito que muda critério, contrato ou mais de uma fase: `/oxe-plan --replan`.
6. Deploy com várias etapas, trem de merge, falhas conhecidas a registrar, `--by-ci` ou higiene de worktrees: aplique `oxe/workflows/ship.md` completo (`oxe-cc workflow path ship --full`).
</process>

<success_criteria>
- [ ] Cada passo só avançou com o anterior verde.
- [ ] Nada de push, merge, sign-off ou exceção sem o OK do usuário.
- [ ] Termina com o **Próximo passo** de `oxe-cc status --json`.
</success_criteria>
