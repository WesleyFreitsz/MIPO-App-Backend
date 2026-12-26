-- Integridade: vínculo único no chat e e-mail único sem diferenciar maiúsculas.
-- Rode a parte 1 e resolva o que aparecer. Só depois rode a parte 2.
-- Não entra no "db-tools.js migrate" porque ele não mostra o resultado das consultas.

-- ===== PARTE 1: só leitura =====

-- 1.1 Mesma pessoa mais de uma vez no mesmo chat. Bloqueia o índice 2.1.
SELECT "chatId", "userId", count(*) AS vezes, array_agg(id ORDER BY "joinedAt") AS vinculos
FROM chat_members
GROUP BY "chatId", "userId"
HAVING count(*) > 1;

-- 1.2 E-mails que só diferem por maiúsculas. Bloqueia o índice 2.2.
SELECT lower(email) AS email_normalizado, count(*) AS contas,
       array_agg(id ORDER BY "createdAt") AS ids
FROM "user"
WHERE email IS NOT NULL
GROUP BY lower(email)
HAVING count(*) > 1;

-- 1.3 Conversas privadas repetidas entre as mesmas duas pessoas (toque duplo antigo).
SELECT participantes, array_agg("chatId") AS chats
FROM (
  SELECT m."chatId", array_agg(DISTINCT m."userId" ORDER BY m."userId") AS participantes
  FROM chat_members m
  JOIN chats c ON c.id = m."chatId" AND c.type = 'PRIVATE'
  GROUP BY m."chatId"
) privados
WHERE cardinality(participantes) = 2
GROUP BY participantes
HAVING count(*) > 1;

-- 1.4 Conversas privadas com terceiros adicionados antes da correção.
SELECT m."chatId", count(DISTINCT m."userId") AS pessoas, array_agg(DISTINCT m."userId") AS membros
FROM chat_members m
JOIN chats c ON c.id = m."chatId" AND c.type = 'PRIVATE'
GROUP BY m."chatId"
HAVING count(DISTINCT m."userId") > 2;

-- 1.5 Avatares antigos gravados em base64, que ainda pesam nas listagens.
SELECT id, length("avatarUrl") AS tamanho
FROM "user"
WHERE "avatarUrl" LIKE 'data:%'
ORDER BY tamanho DESC;

-- ===== PARTE 2: só com 1.1 e 1.2 vazias =====
-- Se ainda houver duplicado, o CREATE falha e nada muda.

-- 2.1
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_chat_members_chat_user" ON chat_members ("chatId", "userId");

-- 2.2
CREATE UNIQUE INDEX IF NOT EXISTS "UQ_user_email_lower" ON "user" (lower(email));
