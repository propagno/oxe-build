# OXE — Workflow: verify (enxuto)

Variante para `profile: "lean"` ou `plan_ceremony: "lean"` em `.oxe/config.json`. Substitui `oxe/workflows/verify.md`: não leia o arquivo completo nem as referências dele, exceto no último caso abaixo.

<objective>
Dar o veredito da fase pelo runtime, num comando, e dizer o próximo passo. No lean, o `/oxe-execute` já verifica ao fechar a fase (`oxe-cc phase close`); este workflow serve para conferir antes disso, depois de uma correção ou a pedido do usuário.
</objective>

<context>
- O veredito é o código de saída do `oxe-cc runtime verify`: `0` passou, `1` reprovou, `2` bloqueado (sign-off humano ou check sem comando). Ele roda os testes de aceite congelados, o check de cada tarefa, a regressão das fases fechadas e os gates do projeto, e projeta o `VERIFY.md`.
- A saída `--json` é compacta; o relatório completo fica em `.oxe/runs/<run_id>/verify-full.json`, e a saída inteira de cada check em `.oxe/evidence/runs/<run_id>/…/evidence.ndjson`.
- Sign-off, `spec approve` e as exceções (`--accept-*`, `--force`) são do usuário: nunca rode em nome dele. No Claude Code o hook do OXE bloqueia o agente nesses comandos; mostre o comando para o usuário rodar com `!`.
- Teste de aceite congelado não se edita. Se um deles estiver errado, a saída é `oxe-cc plan amend-test <arquivo> --reason "<CR>"`, com o OK do usuário.
- Use `oxe-cc`, nunca `npx oxe-cc` sem versão.
</context>

<process>
1. `oxe-cc runtime verify --json`, uma vez.
2. **Saída 0:** responda em até 5 linhas: total de checks, regressão `x/y`, gates `x/y` e o **Próximo passo** de `oxe-cc status --json` (com programa, normalmente `oxe-cc phase close`). Não reaudite o plano, não rode os comandos das tarefas de novo, não reescreva o `VERIFY.md`.
3. **Saída 1:** liste cada check vermelho com a primeira linha do erro e o arquivo. Só aqui investigue (leia o que falhou). Termine com o que corrigir; não marque nada como passou. Regressão de fase anterior é defeito do código novo, não do teste antigo.
4. **Saída 2:** liste os critérios que pedem sign-off humano, com o comando que o usuário roda (`oxe-cc runtime signoff --phase <Fn> --criteria <ids> --by <quem> --evidence <caminho|url>`), e pare.
5. Teste congelado alterado: confira a seção **Emendas de aceite** do `VERIFY.md` antes de acusar adulteração; só arquivo alterado fora desse registro é `acceptance_tampered`.
6. Com `--gaps`, `--security`, `--ui`, `--pr` ou `--diff`, com `verification_depth: "thorough"` ou com o runtime indisponível: aplique `oxe/workflows/verify.md` completo (o `oxe-cc workflow path verify --full` devolve o caminho dele).
</process>

<success_criteria>
- [ ] Um `runtime verify`, e o veredito dito pelo código de saída.
- [ ] Nada assinado, aprovado ou aceito em nome do usuário.
- [ ] Próximo passo vindo do `oxe-cc status --json`.
</success_criteria>
