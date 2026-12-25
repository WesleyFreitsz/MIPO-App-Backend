import { ValidationPipe } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import { JwtService } from '@nestjs/jwt';
import { NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import * as bcrypt from 'bcrypt';
import { AddressInfo } from 'net';
import { io, Socket } from 'socket.io-client';
import request from 'supertest';
import { DataSource, DeepPartial } from 'typeorm';
import { AppModule } from 'src/app.module';
import { ChatMember } from 'src/chats/entities/chat-member.entity';
import { Chat, ChatType } from 'src/chats/entities/chat.entity';
import { AllExceptionsFilter } from 'src/common/filters/all-exceptions.filter';
import { Event, EventStatus } from 'src/events/entities/event.entity';
import {
  Friendship,
  FriendshipStatus,
} from 'src/friends/entities/friendship.entity';
import { LEGAL_VERSION } from 'src/legal/legal.constants';
import { Notifications } from 'src/notifications/entities/notifications.entity';
import { MenuItem } from 'src/orders/entities/menu-item.entity';
import { OrderItem } from 'src/orders/entities/order-item.entity';
import { OrderTab } from 'src/orders/entities/order-tab.entity';
import { Order } from 'src/orders/entities/order.entity';
import { Post } from 'src/posts/entities/post.entity';
import { Report, ReportType } from 'src/reports/entities/report.entity';
import { User, UserRole } from 'src/users/entities/user.entity';

const PUBLIC_KEYS = ['avatarUrl', 'id', 'name', 'nickname'];
const PASSWORD = 'segredo1';

type Method = 'get' | 'post' | 'patch' | 'delete';
interface ApiResponse<T> {
  status: number;
  body: T;
}
interface WithId {
  id: string;
}

describe('API contra Postgres real', () => {
  let app: NestExpressApplication;
  let db: DataSource;
  let baseUrl: string;
  let passwordHash: string;
  let userCount = 0;
  const jwt = new JwtService({ secret: process.env.JWT_SECRET });
  const sockets: Socket[] = [];

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication<NestExpressApplication>();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    app.useGlobalFilters(
      new AllExceptionsFilter(app.get(HttpAdapterHost).httpAdapter),
    );
    db = app.get(DataSource);
    // synchronize(true) apaga tudo: confirma que é mesmo o banco descartável.
    expect(db.options).toMatchObject({ url: process.env.TEST_DATABASE_URL });
    await db.synchronize(true);
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${port}`;
    passwordHash = await bcrypt.hash(PASSWORD, 4);
  }, 60_000);

  afterEach(() => {
    sockets.splice(0).forEach((socket) => socket.disconnect());
  });

  afterAll(async () => {
    await app?.close();
  });

  function createUser(overrides: DeepPartial<User> = {}) {
    userCount += 1;
    return db.getRepository(User).save({
      name: `Pessoa ${userCount}`,
      nickname: `pessoa${userCount}`,
      city: 'Londrina',
      password: passwordHash,
      ...overrides,
    });
  }

  function createUsers(total: number) {
    return Promise.all(Array.from({ length: total }, () => createUser()));
  }

  const tokenFor = (user: User) =>
    jwt.sign({ sub: user.id, name: user.name, role: user.role });

  async function call<T = WithId>(
    user: User | null,
    method: Method,
    path: string,
    body?: object,
  ): Promise<ApiResponse<T>> {
    const pending = request(baseUrl)[method](path);
    if (user) void pending.set('Authorization', `Bearer ${tokenFor(user)}`);
    const response = await pending.send(body);
    return { status: response.status, body: response.body as T };
  }

  async function connect(user: User, namespace = '') {
    const socket = io(`${baseUrl}${namespace}`, {
      transports: ['websocket'],
      forceNew: true,
      auth: { token: tokenFor(user) },
    });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    });
    // O servidor entra nas salas depois do handshake; a resposta do 'auth' garante a ordem.
    await socket.emitWithAck('auth');
    await new Promise((resolve) => setTimeout(resolve, 100));
    return socket;
  }

  function collect(socket: Socket, eventName: string) {
    const received: unknown[] = [];
    socket.on(eventName, (payload: unknown) => received.push(payload));
    return received;
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 200));

  function block(user: User, target: User) {
    return db.getRepository(Friendship).save({
      userId: user.id,
      friendId: target.id,
      status: FriendshipStatus.BLOCKED,
    });
  }

  function createEvent(creator: User, participants: User[] = []) {
    return db.getRepository(Event).save({
      title: 'Noite de jogos',
      description: 'Traga seu jogo',
      space: 'SALAO' as Event['space'],
      dateTime: new Date(Date.now() - 60_000),
      status: EventStatus.APPROVED,
      creator,
      participants,
      checkedInUserIds: [],
    });
  }

  async function rejectNewMembership(user: User, run: () => Promise<void>) {
    await db.query(
      `ALTER TABLE chat_members ADD CONSTRAINT teste_falha CHECK ("userId" <> '${user.id}') NOT VALID`,
    );
    try {
      await run();
    } finally {
      await db.query('ALTER TABLE chat_members DROP CONSTRAINT teste_falha');
    }
  }

  describe('cadastro exposto', () => {
    it('GET /events exige login', async () => {
      expect((await call(null, 'get', '/events')).status).toBe(401);
    });

    it('evento mostra só a projeção pública de criador e participantes', async () => {
      const [creator, participant] = await createUsers(2);
      const event = await createEvent(creator, [participant]);

      const { body } = await call<Event[]>(participant, 'get', '/events');

      const listed = body.find((item) => item.id === event.id)!;
      expect(Object.keys(listed.creator).sort()).toEqual(PUBLIC_KEYS);
      expect(Object.keys(listed.participants[0]).sort()).toEqual(PUBLIC_KEYS);
    });

    it('feed, comentários, amigos e chats usam a mesma projeção', async () => {
      const [ana, bia] = await createUsers(2);
      await db.getRepository(Friendship).save({
        userId: ana.id,
        friendId: bia.id,
        status: FriendshipStatus.ACCEPTED,
      });
      const post = await call(bia, 'post', '/posts', { content: 'Oi' });
      await call(bia, 'post', `/posts/${post.body.id}/comments`, {
        content: 'Alguém joga?',
      });
      const chat = await call<Chat>(ana, 'post', `/chats/private/${bia.id}`);
      await call(bia, 'post', `/chats/${chat.body.id}/messages`, {
        content: 'Bora',
      });

      const feed = await call<{ data: Post[] }>(ana, 'get', '/posts/feed');
      const comments = await call<{ data: { user: User }[] }>(
        ana,
        'get',
        `/posts/${post.body.id}/comments`,
      );
      const friends = await call<{ data: User[] }>(ana, 'get', '/friends');
      const messages = await call<{ data: { user: User }[] }>(
        ana,
        'get',
        `/chats/${chat.body.id}/messages`,
      );
      const chats = await call<{ data: Chat[] }>(ana, 'get', '/chats');

      const exposed = [
        feed.body.data.find((item) => item.id === post.body.id)!.user,
        comments.body.data[0].user,
        friends.body.data[0],
        messages.body.data[0].user,
        chats.body.data[0].lastMessage.user,
        ...chats.body.data[0].members.map((member) => member.user),
        ...chat.body.members.map((member) => member.user),
      ];
      expect(exposed).toHaveLength(9);
      for (const user of exposed) {
        expect(Object.keys(user).sort()).toEqual(PUBLIC_KEYS);
      }
    });
  });

  describe('sockets já conectados', () => {
    it('banir derruba as conexões nos dois namespaces', async () => {
      const [admin, target] = await Promise.all([
        createUser({ role: UserRole.ADMIN }),
        createUser(),
      ]);
      const notifications = await connect(target);
      const chats = await connect(target, '/chats');

      const { status } = await call(admin, 'patch', `/users/${target.id}/ban`, {
        banned: true,
      });
      await settle();

      expect(status).toBe(200);
      expect(notifications.connected).toBe(false);
      expect(chats.connected).toBe(false);
    });

    it('quem é removido do grupo para de receber as mensagens', async () => {
      const [admin, member] = await createUsers(2);
      const { body: chat } = await call(admin, 'post', '/chats/group', {
        name: 'Mesa de quinta',
      });
      await call(admin, 'post', `/chats/${chat.id}/members`, {
        memberIds: [member.id],
      });
      const socket = await connect(member, '/chats');
      await socket.emitWithAck('chat:join', { chatId: chat.id });
      const received = collect(socket, 'message:new');

      await call(admin, 'post', `/chats/${chat.id}/messages`, {
        content: 'antes',
      });
      await settle();
      await call(admin, 'delete', `/chats/${chat.id}/members/${member.id}`);
      await call(admin, 'post', `/chats/${chat.id}/messages`, {
        content: 'depois',
      });
      await settle();

      expect(received).toHaveLength(1);
      expect(socket.connected).toBe(true);
    });

    it('sair do evento também tira da sala do chat dele', async () => {
      const [admin, guest] = await Promise.all([
        createUser({ role: UserRole.ADMIN }),
        createUser(),
      ]);
      const { body: event } = await call<Event>(admin, 'post', '/events', {
        title: 'Campeonato',
        description: 'Azul',
        space: 'SALAO',
        dateTime: new Date(Date.now() + 3_600_000).toISOString(),
      });
      await call(guest, 'post', `/events/${event.id}/toggle`);
      const socket = await connect(guest, '/chats');
      await socket.emitWithAck('chat:join', { chatId: event.chatId });
      const received = collect(socket, 'message:new');

      await call(guest, 'post', `/events/${event.id}/toggle`);
      await call(admin, 'post', `/chats/${event.chatId}/messages`, {
        content: 'só para quem vai',
      });
      await settle();

      expect(received).toHaveLength(0);
    });

    it('trocar o papel ajusta a sala da equipe sem derrubar a conexão', async () => {
      const [admin, person] = await Promise.all([
        createUser({ role: UserRole.ADMIN }),
        createUser({ role: UserRole.WAITER }),
      ]);
      const { customer, menuItem } = await openTab();
      const socket = await connect(person);
      const received = collect(socket, 'order:new');
      const order = () =>
        call(customer, 'post', '/orders', {
          items: [{ kind: 'MENU', menuItemId: menuItem.id, quantity: 1 }],
        });

      await order();
      await settle();
      await call(admin, 'patch', `/users/${person.id}/role`, { role: 'USER' });
      await order();
      await settle();
      expect(received).toHaveLength(1);

      await call(admin, 'patch', `/users/${person.id}/role`, {
        role: 'WAITER',
      });
      await order();
      await settle();
      expect(received).toHaveLength(2);
      expect(socket.connected).toBe(true);
    });
  });

  describe('denúncias', () => {
    const createPost = (author: User) =>
      db.getRepository(Post).save({ userId: author.id, content: 'ofensa' });

    const isBanned = async (user: User) =>
      (await db.getRepository(User).findOneByOrFail({ id: user.id })).banned;

    it('recusa denúncia que aponta outra pessoa como autora do post', async () => {
      const [reporter, author, innocent] = await createUsers(3);
      const post = await createPost(author);
      const report = (reportedUserId: string) =>
        call(reporter, 'post', '/reports', {
          reason: 'Ofensa',
          postId: post.id,
          reportedUserId,
        });

      expect((await report(innocent.id)).status).toBe(400);
      expect((await report(author.id)).status).toBe(201);
    });

    it('denúncia antiga com autor trocado não bane ninguém', async () => {
      const [moderator, reporter, author, innocent] = await Promise.all([
        createUser({ role: UserRole.MODERATOR }),
        createUser(),
        createUser(),
        createUser(),
      ]);
      const report = await db.getRepository(Report).save({
        type: ReportType.POST,
        reason: 'Ofensa',
        reporterUser: reporter,
        reportedUser: innocent,
        post: await createPost(author),
      });

      const { status } = await call(
        moderator,
        'patch',
        `/reports/${report.id}/ban-user`,
      );

      expect(status).toBe(400);
      expect(await isBanned(innocent)).toBe(false);
      expect(await isBanned(author)).toBe(false);
    });

    it('remover o post fecha a denúncia e avisa o autor', async () => {
      const [moderator, reporter, author] = await Promise.all([
        createUser({ role: UserRole.MODERATOR }),
        createUser(),
        createUser(),
      ]);
      const post = await createPost(author);
      const { body: report } = await call(reporter, 'post', '/reports', {
        reason: 'Ofensa',
        postId: post.id,
        reportedUserId: author.id,
      });

      const { status } = await call(
        moderator,
        'patch',
        `/reports/${report.id}/remove-post`,
      );

      expect(status).toBe(200);
      expect(await db.getRepository(Post).existsBy({ id: post.id })).toBe(
        false,
      );
      const pending = await call<WithId[]>(moderator, 'get', '/reports');
      expect(pending.body.map(({ id }) => id)).not.toContain(report.id);
      expect(
        await db.getRepository(Notifications).countBy({
          user: { id: author.id },
          title: 'Uma publicação sua foi removida',
        }),
      ).toBe(1);
    });

    it('moderador bane jogador, mas não alguém da equipe', async () => {
      const [moderator, admin, reporter, player] = await Promise.all([
        createUser({ role: UserRole.MODERATOR }),
        createUser({ role: UserRole.ADMIN }),
        createUser(),
        createUser(),
      ]);
      const banByReport = async (target: User) => {
        const { body } = await call(reporter, 'post', '/reports', {
          reason: 'Ofensa',
          type: 'USER',
          reportedUserId: target.id,
        });
        return call(moderator, 'patch', `/reports/${body.id}/ban-user`);
      };

      expect((await banByReport(admin)).status).toBe(403);
      expect(await isBanned(admin)).toBe(false);
      expect((await banByReport(player)).status).toBe(200);
      expect(await isBanned(player)).toBe(true);
    });
  });

  describe('chat', () => {
    it('não aceita terceiro em conversa privada', async () => {
      const [ana, bruno, caio] = await createUsers(3);
      const { body: chat } = await call(
        ana,
        'post',
        `/chats/private/${bruno.id}`,
      );

      const { status } = await call(ana, 'post', `/chats/${chat.id}/members`, {
        memberIds: [caio.id],
      });

      expect(status).toBe(400);
      expect(
        (await call(caio, 'get', `/chats/${chat.id}/messages`)).status,
      ).toBe(403);
    });

    it('grupo ignora quem tem bloqueio com quem está adicionando', async () => {
      const [ana, blocker, friend] = await createUsers(3);
      await block(blocker, ana);
      const { body: chat } = await call(ana, 'post', '/chats/group', {
        name: 'Mesa',
      });

      const { body } = await call<Chat>(
        ana,
        'post',
        `/chats/${chat.id}/members`,
        { memberIds: [blocker.id, friend.id] },
      );

      expect(body.members.map((member) => member.userId).sort()).toEqual(
        [ana.id, friend.id].sort(),
      );
    });

    it('toque duplo dos dois lados abre uma conversa só', async () => {
      const [ana, bruno] = await createUsers(2);

      const responses = await Promise.all([
        call(ana, 'post', `/chats/private/${bruno.id}`),
        call(ana, 'post', `/chats/private/${bruno.id}`),
        call(bruno, 'post', `/chats/private/${ana.id}`),
        call(bruno, 'post', `/chats/private/${ana.id}`),
      ]);

      expect(new Set(responses.map(({ body }) => body.id)).size).toBe(1);
    });

    it('conversa privada antiga: abre a mais recente e nunca a que tem um terceiro', async () => {
      const [ana, bruno, caio] = await createUsers(3);
      const oldChat = async (updatedAt: string, members: User[]) => {
        const chat = await db.getRepository(Chat).save({
          type: ChatType.PRIVATE,
          name: 'antiga',
          createdByUserId: ana.id,
        });
        await db
          .getRepository(ChatMember)
          .save(members.map(({ id }) => ({ chatId: chat.id, userId: id })));
        await db.getRepository(Chat).update(chat.id, {
          updatedAt: new Date(updatedAt),
        });
        return chat;
      };
      await oldChat('2026-01-01', [ana, bruno]);
      const latest = await oldChat('2026-03-01', [ana, bruno]);
      await oldChat('2026-02-01', [ana, bruno]);
      await oldChat('2026-04-01', [ana, bruno, caio]);

      const { body } = await call(bruno, 'post', `/chats/private/${ana.id}`);

      expect(body.id).toBe(latest.id);
    });

    it('quem saiu do grupo ou foi bloqueado não reescreve mensagem antiga', async () => {
      const [ana, bruno] = await createUsers(2);
      const { body: group } = await call(ana, 'post', '/chats/group', {
        name: 'Mesa',
      });
      await call(ana, 'post', `/chats/${group.id}/members`, {
        memberIds: [bruno.id],
      });
      const { body: privateChat } = await call(
        ana,
        'post',
        `/chats/private/${bruno.id}`,
      );
      const send = async (chatId: string) =>
        (
          await call(bruno, 'post', `/chats/${chatId}/messages`, {
            content: 'oi',
          })
        ).body.id;
      const edit = async (messageId: string) =>
        (
          await call(bruno, 'patch', `/chats/messages/${messageId}`, {
            content: 'recado novo',
          })
        ).status;
      const inGroup = await send(group.id);
      const inPrivate = await send(privateChat.id);
      expect([await edit(inGroup), await edit(inPrivate)]).toEqual([200, 200]);

      await call(ana, 'delete', `/chats/${group.id}/members/${bruno.id}`);
      await block(ana, bruno);

      expect([await edit(inGroup), await edit(inPrivate)]).toEqual([403, 403]);
      const reaction = await call(
        bruno,
        'post',
        `/chats/messages/${inPrivate}/reactions`,
        { emoji: '👍' },
      );
      expect(reaction.status).toBe(403);
    });

    it('remover do grupo vale mesmo com vínculo duplicado no banco', async () => {
      const [ana, bia, caio] = await createUsers(3);
      const { body: chat } = await call(ana, 'post', '/chats/group', {
        name: 'Mesa',
      });
      await db.query('DROP INDEX "UQ_chat_members_chat_user"');
      try {
        const twice = [bia, bia, caio, caio];
        await db
          .getRepository(ChatMember)
          .save(twice.map(({ id }) => ({ chatId: chat.id, userId: id })));

        await call(ana, 'delete', `/chats/${chat.id}/members/${bia.id}`);
        await call(caio, 'post', `/chats/${chat.id}/leave`);
      } finally {
        await db.query(
          `DELETE FROM chat_members a USING chat_members b
           WHERE a."chatId" = b."chatId" AND a."userId" = b."userId" AND a.id > b.id`,
        );
        await db.query(
          'CREATE UNIQUE INDEX "UQ_chat_members_chat_user" ON chat_members ("chatId", "userId")',
        );
      }

      for (const person of [bia, caio]) {
        const path = `/chats/${chat.id}/messages`;
        expect((await call(person, 'get', path)).status).toBe(403);
      }
    });

    it('visto por último não vaza nos detalhes do chat', async () => {
      const [ana, bruno] = await createUsers(2);
      const { body: chat } = await call(
        ana,
        'post',
        `/chats/private/${bruno.id}`,
      );
      await db
        .getRepository(ChatMember)
        .update({ userId: bruno.id }, { lastSeenAt: new Date() });
      const showLastSeen = (value: boolean) =>
        call(bruno, 'patch', '/users/profile', { showLastSeen: value });
      const seenByAna = async () => {
        const details = await call<Chat>(ana, 'get', `/chats/${chat.id}`);
        const list = await call<{ data: Chat[] }>(ana, 'get', '/chats');
        return [details.body, list.body.data[0]].map(
          ({ members }) =>
            members.find(({ userId }) => userId === bruno.id)!.lastSeenAt,
        );
      };
      expect(await seenByAna()).toEqual([
        expect.any(String),
        expect.any(String),
      ]);

      await showLastSeen(false);
      expect(await seenByAna()).toEqual([null, null]);

      await showLastSeen(true);
      await block(bruno, ana);
      expect(await seenByAna()).toEqual([null, null]);
    });

    it('duas pessoas topando a mesma partida juntas caem no mesmo chat', async () => {
      const [creator, ...guests] = await createUsers(4);
      const { body: playCall } = await call(creator, 'post', '/play-calls', {
        mode: 'SCHEDULED',
        title: 'Catan',
        scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
        slotsNeeded: 3,
      });

      const joined = await Promise.all(
        guests.map((guest) =>
          call(guest, 'post', `/play-calls/${playCall.id}/join`),
        ),
      );

      expect(joined.map(({ status }) => status)).toEqual([201, 201, 201]);
      const chats = await db.getRepository(Chat).find({
        where: { createdByUserId: creator.id },
        relations: { members: true },
      });
      expect(chats).toHaveLength(1);
      expect(chats[0].members.map(({ userId }) => userId).sort()).toEqual(
        [creator, ...guests].map(({ id }) => id).sort(),
      );
    });

    it('falha no meio não deixa grupo nem evento órfão', async () => {
      const creator = await createUser();
      await rejectNewMembership(creator, async () => {
        const group = await call(creator, 'post', '/chats/group', {
          name: 'Mesa',
        });
        const event = await call(creator, 'post', '/events', {
          title: 'Campeonato',
          description: 'Azul',
          space: 'SALAO',
          dateTime: new Date().toISOString(),
        });
        const other = await createUser();
        const privateChat = await call(
          creator,
          'post',
          `/chats/private/${other.id}`,
        );
        expect([group.status, event.status, privateChat.status]).toEqual([
          500, 500, 500,
        ]);
      });

      expect(
        await db.getRepository(Chat).countBy({ createdByUserId: creator.id }),
      ).toBe(0);
      expect(
        await db.getRepository(Event).countBy({ creator: { id: creator.id } }),
      ).toBe(0);
    });

    it('adicionar a mesma pessoa duas vezes ao mesmo tempo cria um vínculo só', async () => {
      const [ana, bia] = await createUsers(2);
      const { body: chat } = await call(ana, 'post', '/chats/group', {
        name: 'Mesa',
      });
      const add = () =>
        call(ana, 'post', `/chats/${chat.id}/members`, { memberIds: [bia.id] });

      const responses = await Promise.all([add(), add(), add()]);

      expect(responses.map(({ status }) => status)).toEqual([201, 201, 201]);
      expect(
        await db
          .getRepository(ChatMember)
          .countBy({ chatId: chat.id, userId: bia.id }),
      ).toBe(1);
    });
  });

  describe('concorrência em eventos', () => {
    it('confirmações simultâneas não se apagam', async () => {
      const guests = await createUsers(8);
      const event = await createEvent(guests[0]);

      await Promise.all(
        guests.map(async (guest, index) => {
          await new Promise((resolve) => setTimeout(resolve, index * 4));
          return call(guest, 'post', `/events/${event.id}/toggle`);
        }),
      );

      const saved = await db.getRepository(Event).findOneOrFail({
        where: { id: event.id },
        relations: { participants: true },
      });
      expect(saved.participants).toHaveLength(8);
    });

    it('confirmar e desistir continua alternando', async () => {
      const [creator, guest] = await createUsers(2);
      const event = await createEvent(creator);
      const toggle = () =>
        call<Event>(guest, 'post', `/events/${event.id}/toggle`);

      expect((await toggle()).body.participants).toHaveLength(1);
      expect((await toggle()).body.participants).toHaveLength(0);
    });

    it('check-ins simultâneos ficam todos registrados', async () => {
      const guests = await createUsers(8);
      const event = await createEvent(guests[0], guests);

      const responses = await Promise.all(
        guests.map((guest) =>
          call(guest, 'post', `/events/${event.id}/checkin`),
        ),
      );

      const saved = await db
        .getRepository(Event)
        .findOneByOrFail({ id: event.id });
      expect(responses.map(({ status }) => status)).toEqual(
        Array<number>(8).fill(201),
      );
      expect([...saved.checkedInUserIds].sort()).toEqual(
        guests.map((guest) => guest.id).sort(),
      );
    });

    it('toque duplo no check-in conta uma participação só', async () => {
      const guest = await createUser();
      const event = await createEvent(guest, [guest]);
      const checkIn = () => call(guest, 'post', `/events/${event.id}/checkin`);

      const responses = await Promise.all([checkIn(), checkIn(), checkIn()]);

      expect(responses.map(({ status }) => status).sort()).toEqual([
        201, 400, 400,
      ]);
      const saved = await db
        .getRepository(User)
        .findOneByOrFail({ id: guest.id });
      expect(saved.participation).toBe(1);
    });

    it('editar o evento não apaga check-in feito no meio', async () => {
      const [creator, guest] = await createUsers(2);
      const event = await createEvent(creator, [guest]);
      const stale = await db
        .getRepository(Event)
        .findOneByOrFail({ id: event.id });
      await call(guest, 'post', `/events/${event.id}/checkin`);

      await db.getRepository(Event).save({ ...stale, title: 'Novo título' });

      const saved = await db
        .getRepository(Event)
        .findOneByOrFail({ id: event.id });
      expect(saved.title).toBe('Novo título');
      expect(saved.checkedInUserIds).toEqual([guest.id]);
    });
  });

  describe('bloqueio no feed', () => {
    it('some do feed, dos comentários e das menções nos dois sentidos', async () => {
      const [ana, bruno, carla] = await createUsers(3);
      const anaPost = await call(ana, 'post', '/posts', { content: 'Da Ana' });
      const brunoPost = await call(bruno, 'post', '/posts', {
        content: 'Do Bruno',
      });
      const carlaPost = await call(carla, 'post', '/posts', {
        content: 'Da Carla',
      });
      const comments = `/posts/${carlaPost.body.id}/comments`;
      await call(bruno, 'post', comments, { content: 'Oi' });
      await block(ana, bruno);

      const feedIds = async (viewer: User) =>
        (
          await call<{ data: WithId[] }>(viewer, 'get', '/posts/feed')
        ).body.data.map((post) => post.id);
      expect(await feedIds(ana)).not.toContain(brunoPost.body.id);
      expect(await feedIds(bruno)).not.toContain(anaPost.body.id);
      expect(await feedIds(carla)).toEqual(
        expect.arrayContaining([anaPost.body.id, brunoPost.body.id]),
      );

      const listed = await call<{ data: WithId[]; total: number }>(
        ana,
        'get',
        comments,
      );
      expect(listed.body).toMatchObject({ data: [], total: 0 });
      const profile = await call<{ data: WithId[] }>(
        bruno,
        'get',
        `/posts/user/${ana.id}`,
      );
      expect(profile.body.data).toEqual([]);

      const onAnaPost = `/posts/${anaPost.body.id}`;
      const attempts = await Promise.all([
        call(bruno, 'get', onAnaPost),
        call(bruno, 'post', `${onAnaPost}/like`),
        call(bruno, 'post', `${onAnaPost}/comments`, { content: 'Oi' }),
      ]);
      expect(attempts.map(({ status }) => status)).toEqual([404, 404, 404]);

      await call(bruno, 'post', comments, { content: `@${ana.nickname} oi` });
      expect(
        await db
          .getRepository(Notifications)
          .countBy({ user: { id: ana.id }, title: 'Você foi mencionado! 📣' }),
      ).toBe(0);
    });
  });

  describe('avatar', () => {
    const base64Avatar = 'data:image/png;base64,iVBORw0KGgo=';

    it('recusa base64 novo e aceita URL', async () => {
      const user = await createUser();
      const update = (avatarUrl: string) =>
        call(user, 'patch', '/users/profile', { avatarUrl });

      expect((await update(base64Avatar)).status).toBe(400);
      expect((await update('https://cdn.mipo.com/a.png')).status).toBe(200);
      expect(
        (await update(`https://cdn.mipo.com/${'a'.repeat(3000)}.png`)).status,
      ).toBe(400);
    });

    it('quem já tinha avatar em base64 ainda consegue salvar o perfil', async () => {
      const user = await createUser({ avatarUrl: base64Avatar });

      const { status, body } = await call<User>(
        user,
        'patch',
        '/users/profile',
        { name: 'Nome novo', avatarUrl: base64Avatar },
      );

      expect(status).toBe(200);
      expect(body.name).toBe('Nome novo');
    });
  });

  async function openTab() {
    const customer = await createUser();
    const tab = await db.getRepository(OrderTab).save({
      userId: customer.id,
      customerName: customer.name,
      cardNumber: customer.id.slice(0, 8),
    });
    const menuItem = await db
      .getRepository(MenuItem)
      .save({ name: 'Pastel', price: 9.5 });
    return { customer, tab, menuItem };
  }

  describe('pedido repetido', () => {
    it('a mesma chave do mesmo cliente gera um pedido só', async () => {
      const { customer, tab, menuItem } = await openTab();
      const order = (clientId?: string) =>
        call<Order>(customer, 'post', '/orders', {
          clientId,
          items: [{ kind: 'MENU', menuItemId: menuItem.id, quantity: 2 }],
        });

      const racing = await Promise.all([
        order('c-1'),
        order('c-1'),
        order('c-1'),
      ]);
      const retried = await order('c-1');

      const ids = [...racing, retried].map(({ body }) => body.id);
      expect(new Set(ids).size).toBe(1);
      expect(retried.body.items).toHaveLength(1);
      expect(await db.getRepository(Order).countBy({ tabId: tab.id })).toBe(1);
      expect(
        await db.getRepository(OrderItem).countBy({ orderId: ids[0] }),
      ).toBe(1);

      await order('c-2');
      await order();
      await order();
      expect(await db.getRepository(Order).countBy({ tabId: tab.id })).toBe(4);
    });

    it('a chave de uma pessoa não devolve o pedido de outra', async () => {
      const [first, second] = [await openTab(), await openTab()];
      const order = ({ customer, menuItem }: typeof first) =>
        call(customer, 'post', '/orders', {
          clientId: 'mesma-chave',
          items: [{ kind: 'MENU', menuItemId: menuItem.id, quantity: 1 }],
        });

      const [a, b] = [await order(first), await order(second)];

      expect(a.status).toBe(201);
      expect(b.status).toBe(201);
      expect(a.body.id).not.toBe(b.body.id);
    });
  });

  describe('autenticação', () => {
    const login = (email: string) =>
      call<{ userId: string }>(null, 'post', '/auth/login', {
        login: email,
        password: PASSWORD,
      });

    it('cadastro grava o e-mail normalizado e login ignora maiúsculas', async () => {
      const register = (email: string) =>
        call<{ userId: string }>(null, 'post', '/auth/register', {
          name: 'Ana Souza',
          login: email,
          password: PASSWORD,
          birthDate: '1990-05-10',
          acceptTerms: true,
          termsVersion: LEGAL_VERSION,
        });

      const created = await register(' Ana@Mipo.com ');
      const saved = await db.getRepository(User).findOneOrFail({
        where: { id: created.body.userId },
        select: { id: true, email: true },
      });

      expect(saved.email).toBe('ana@mipo.com');
      expect((await login('ANA@mipo.com')).body.userId).toBe(saved.id);
      expect((await register('ANA@MIPO.com')).status).toBe(409);
    });

    it('contas antigas com maiúsculas continuam entrando', async () => {
      const legacy = await createUser({ email: 'Legado@Mipo.com' });
      const upper = await createUser({ email: 'Dupla@Mipo.com' });
      const lower = await createUser({ email: 'dupla@mipo.com' });

      expect((await login('legado@mipo.com')).body.userId).toBe(legacy.id);
      expect((await login('Dupla@Mipo.com')).body.userId).toBe(upper.id);
      expect((await login('dupla@mipo.com')).body.userId).toBe(lower.id);
    });

    it('o limite do /auth conta cada pedido uma vez só', async () => {
      const statuses: number[] = [];
      for (let attempt = 0; attempt < 11; attempt += 1) {
        const { status } = await call(null, 'post', '/auth/reset-password', {
          email: 'ninguem@mipo.com',
          code: '000000',
          newPassword: PASSWORD,
        });
        statuses.push(status);
      }

      expect(statuses).toEqual([...Array<number>(10).fill(400), 429]);
    });

    it('trocar o cabeçalho Authorization não zera o limite do /auth', async () => {
      const forgot = (token: string) =>
        request(baseUrl)
          .post('/auth/forgot-password')
          .set('Authorization', `Bearer ${token}`)
          .send({ email: 'ninguem@mipo.com' });

      const statuses: number[] = [];
      for (const token of ['a', 'b', 'c', 'd']) {
        statuses.push((await forgot(token)).status);
      }

      expect(statuses).toEqual([201, 201, 201, 429]);
    });
  });

  it('a raiz responde ao health check do Render', async () => {
    const { status, body } = await call<object>(null, 'get', '/');
    expect(status).toBe(200);
    expect(body).toEqual({ status: 'ok' });
  });
});
