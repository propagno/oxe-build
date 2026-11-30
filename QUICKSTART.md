# OXE — Primeiros 15 Minutos

> Leitura: ~5 min. Você sai daqui com o projeto configurado e o primeiro ciclo rodando.

---

## 1. Instalar

```bash
npx oxe-cc@latest
```

Responda as perguntas do wizard (IDE, perfil, workstream). O OXE cria `.oxe/` no projeto com STATE.md, config.json e os workflows.

Verifique:

```bash
npx oxe-cc doctor
```

Deve mostrar `✓ Pronto` para Node, workflows e estrutura base. Se aparecer algum `⚠`, siga o conselho na linha.

---

## 2. Primeiro ciclo (modo padrão)

Execute na sua IDE (Cursor, Copilot, Claude Code, etc.):

```
/oxe
```

O router lê STATE.md e sugere exatamente um próximo passo. Siga a recomendação.

**Sequência mínima completa** (a trilha principal; num repositório que já tem código, o `/oxe-spec` mapeia o que precisa):

```
/oxe         → descobre onde você está e qual é o próximo passo
/oxe-spec    → perguntas, requisitos, critérios de aceite e roteiro (SPEC.md, ROADMAP.md)
/oxe-plan    → tarefas por onda, com os testes de aceite congelados antes do código
/oxe-execute → implementa e commita por tarefa
/oxe-verify  → valida os critérios da SPEC
/oxe-ship    → PR, CI e merge (ou --local: só o commit)
```

Com o profile `lean` (`"profile": "lean"` no `.oxe/config.json`), o `/oxe-execute` também fecha a fase (`oxe-cc phase close`): verify, regressão e commit de fechamento. Aprovações (`spec approve`, sign-off, `--accept-*`) são suas: no Claude Code o agente é bloqueado nelas e mostra o comando para você rodar com `!`.

Para uma tarefa pequena (S/M), use o modo rápido:

```
/oxe-quick  → spec + plan + execute + verify em uma sessão
```

---

## 3. Quando usar runtime-first

O pacote `oxe-cc` já traz o runtime compilado, então estes comandos funcionam em qualquer projeto instalado:

```bash
# Verificação formal com manifesto de evidências
npx oxe-cc runtime verify --dir .

# Listar gates pendentes
npx oxe-cc runtime gates list --dir .

# Promover run verificada para PR draft
npx oxe-cc runtime promote --dir . --target pr_draft

# Recuperar run pausada ou interrompida
npx oxe-cc runtime recover --dir . --run-id <id>
```


---

## 4. Validação dos 5 minutos

Após o primeiro ciclo completo, estas 5 coisas devem estar verdes:

| # | O que checar | Como |
|---|-------------|------|
| 1 | STATE.md mostra `verify_complete` ou `plan_complete` | `cat .oxe/STATE.md` |
| 2 | Nenhum `ERROR` em `oxe-cc doctor` | `npx oxe-cc doctor` |
| 3 | `oxe-cc status` retorna próximo passo claro | `npx oxe-cc status` |
| 4 | SPEC.md tem critérios de aceite preenchidos | `cat .oxe/SPEC.md` |
| 5 | VERIFY.md existe (se ciclo completo) | `cat .oxe/VERIFY.md` |

Se algum falhar, rode `/oxe` — o router vai diagnosticar e sugerir a ação correta.

---

## 5. Próximos passos

- **Para times** → [`docs/TEAM-ADOPTION.md`](docs/TEAM-ADOPTION.md)
- **Por papel (executor/reviewer/operador)** → [`docs/ROLES.md`](docs/ROLES.md)
- **Exemplo completo reproduzível** → [`docs/WALKTHROUGH.md`](docs/WALKTHROUGH.md)
- **Incidentes e gates** → [`docs/INCIDENT-PLAYBOOK.md`](docs/INCIDENT-PLAYBOOK.md)
- **Suporte por runtime** → [`docs/RUNTIME-SMOKE-MATRIX.md`](docs/RUNTIME-SMOKE-MATRIX.md)
- **Referência completa** → [`README.md`](README.md)
