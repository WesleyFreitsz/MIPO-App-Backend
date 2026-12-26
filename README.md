# MIPO API

API da MIPO, uma loja de jogos de tabuleiro. O cliente faz check-in na loja, abre comanda, pede comida e jogos pelo celular, confirma presença em eventos, conversa com os amigos e marca partidas. A equipe recebe os pedidos em um tablet e cuida da moderação.

O cliente é o app em React Native do repositório `MIPO-App-Frontend`. Aqui ficam a API REST e os sockets, em NestJS, TypeORM e Postgres.

## Quem faz o quê

- `USER`: cliente da loja.
- `WAITER`: garçom. Recebe e atualiza pedidos e comandas.
- `MODERATOR`: aprova eventos e trata denúncias. Não bane ninguém da equipe.
- `ADMIN`: tudo, incluindo cardápio, papéis e jogos do mês.

Cada pasta de `src/` é um módulo: `auth`, `users`, `friends`, `posts`, `chats`, `events`, `store-visits` (check-in na loja), `orders` (cardápio, comanda e pedidos), `games`, `game-plays`, `play-calls` (procuro jogadores), `monthly-games`, `achievements`, `rewards`, `reviews`, `finance`, `notifications`, `reports`, `uploads`, `legal` e `retention`. Rotas, regras e eventos de socket estão em [docs/FLUXOS.md](docs/FLUXOS.md).

## Concorrência

O app é usado de pé, no Wi-Fi da loja. Toque duplo, pedido reenviado e várias pessoas confirmando presença ao mesmo tempo são casos normais. Por isso quem decide é o banco, em vez de o código ler, alterar na memória e salvar de volta:

- **Presença e check-in em evento** são um `INSERT`, `DELETE` ou `UPDATE` direto com condição. Ler o evento e salvar a lista inteira fazia uma pessoa apagar a confirmação da outra.
- **Pedido reenviado** com o mesmo `clientId` devolve o pedido já criado. O id do pedido é calculado a partir do usuário e dessa chave, então a chave primária barra o segundo.
- **Conversa privada** é criada sob uma trava do Postgres para aquele par de pessoas. O segundo toque espera e encontra a conversa pronta.
- **Status de pedido** só muda se ninguém mudou no meio do caminho. Quem chega depois recebe 409.

`test/api.e2e-spec.ts` dispara essas chamadas em paralelo contra um Postgres de verdade.

## Rodar local

Precisa de Node 22 e de um Postgres.

```bash
npm ci
cp .env.example .env
npm run start:dev
```

No `.env`, aponte `DIRECT_URL` para um banco local vazio e use `DB_SSL=false` e `DB_SYNCHRONIZE=true` para criar as tabelas. As variáveis de storage precisam ter algum valor para a API subir, mas só são usadas em upload. A API responde em `http://localhost:3000`.

| Variável | Obrigatória | Descrição |
|---|---|---|
| `DIRECT_URL` | Sim | URL do Postgres. |
| `JWT_SECRET` | Sim | Assina os tokens. |
| `STORAGE_ENDPOINT`, `STORAGE_REGION` | Sim | Storage compatível com S3 (hoje, Backblaze B2). |
| `STORAGE_ACCESS_KEY_ID`, `STORAGE_SECRET_ACCESS_KEY` | Sim | Chave do storage. |
| `STORAGE_BUCKET` | Sim | Bucket dos uploads. |
| `STORAGE_PUBLIC_URL` | Sim | Endereço público dos arquivos, sem barra no fim. Com bucket privado, é a URL do Worker em `workers/files-proxy`. |
| `STORAGE_FORCE_PATH_STYLE` | Não | `true` para emulador S3 local. |
| `DB_SYNCHRONIZE` | Não | `true` cria e altera tabelas ao subir. Só em banco local. |
| `DB_SSL` | Não | `verify` exige certificado válido, `false` desliga. Sem valor, usa SSL sem verificar. |
| `DB_SSL_CA` | Não | Certificado da CA, com `\n` no lugar das quebras de linha. |
| `CORS_ORIGINS` | Não | Origens web permitidas, separadas por vírgula. O app não depende disso. |
| `MAIL_HOST`, `MAIL_USER`, `MAIL_PASS` | Não | SMTP do código de recuperação de senha. |
| `PORT` | Não | Padrão 3000. |

## Testes

```bash
npm test
TEST_DATABASE_URL=postgresql://usuario:senha@localhost:5432/mipo_test npm run test:e2e
```

O `test:e2e` apaga e recria as tabelas do banco informado, por isso só aceita endereço local. O GitHub Actions roda os dois.

## Banco em produção

O schema muda só pelos arquivos de `sql/`, nunca por `DB_SYNCHRONIZE`. A ordem e o backup estão em [docs/DEPLOY.md](docs/DEPLOY.md).

`sql/integridade.sql` fica fora dessa ordem porque depende de alguém olhar o resultado:

1. Rode a parte 1. Ela só lê e lista vínculos de chat duplicados, e-mails que diferem por maiúsculas, conversas privadas repetidas ou com terceiros e avatares antigos em base64.
2. Resolva o que apareceu nas consultas 1.1 e 1.2.
3. Rode a parte 2, que cria os índices únicos. Se sobrar duplicado, ela falha e nada muda.

A API funciona antes e depois desse arquivo.

## Limites conhecidos

- Uma instância só. Derrubar o socket de quem foi banido e o limite de requisições dependem da memória do processo; com duas instâncias seria preciso Redis.
- O contador de comentários no feed ainda soma os de quem tem bloqueio com você. A lista não mostra.
- Dois cadastros do mesmo e-mail antigo, um com maiúsculas e outro sem, continuam sendo contas separadas até alguém resolver.
- As páginas legais têm campos entre colchetes (razão social, CNPJ, contato) que o responsável pela loja precisa preencher antes de publicar.
