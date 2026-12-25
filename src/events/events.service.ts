import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Repository, LessThan, Not, Between } from 'typeorm';
import { Event, EventStatus } from './entities/event.entity';
import { NotificationsService } from 'src/notifications/notifications.service';
import { NotificationsGateway } from 'src/notifications/notifications.gateway';
import { User, UserRole } from 'src/users/entities/user.entity';
import { publicUser } from 'src/users/public-user';
import { Chat, ChatType } from 'src/chats/entities/chat.entity';
import {
  ChatMember,
  ChatMemberRole,
} from 'src/chats/entities/chat-member.entity';
import { AchievementsService } from 'src/achievements/achievements.service';
import { Achievement } from 'src/achievements/entities/achievement.entity';
import { AuthenticatedUser } from 'src/auth/authenticated-user.interface';
import { CreateEventDto } from './dto/create-event.dto';
import { UpdateEventDto } from './dto/update-event.dto';
import { dueReminder } from './event-reminders';

const CHECK_IN_WINDOW_MS = 6 * 60 * 60 * 1000;
const PARTICIPANTS_TABLE = 'event_participants_user';

function presentEvent(event: Event) {
  return {
    ...event,
    creator: publicUser(event.creator),
    participants: event.participants?.map((person) => publicUser(person)),
  };
}

@Injectable()
export class EventsService {
  private readonly logger = new Logger(EventsService.name);

  constructor(
    @InjectRepository(Event) private eventRepository: Repository<Event>,
    @InjectRepository(User) private userRepository: Repository<User>,
    @InjectRepository(Chat) private chatRepository: Repository<Chat>,
    // CORREÇÃO: Cada repositório deve ter seu próprio decorador na frente da variável
    @InjectRepository(Achievement)
    private achievementRepository: Repository<Achievement>,
    @InjectRepository(ChatMember)
    private chatMemberRepository: Repository<ChatMember>,
    private achievementsService: AchievementsService,
    private notifService: NotificationsService,
    private notificationsGateway: NotificationsGateway,
  ) {}

  async create(dto: CreateEventDto, reqUser: AuthenticatedUser) {
    const fullUser = await this.userRepository.findOne({
      where: { id: reqUser.userId },
    });
    if (!fullUser) throw new NotFoundException('Usuário não encontrado.');

    const isAdmin = fullUser.role === UserRole.ADMIN;
    const canPublish = isAdmin || fullUser.role === UserRole.MODERATOR;

    const savedEvent = await this.eventRepository.manager.transaction(
      async (manager) => {
        const chat = await manager.save(
          manager.create(Chat, {
            type: ChatType.EVENT,
            name: dto.title,
            imageUrl: dto.bannerUrl ?? null,
            createdByUserId: fullUser.id,
          }),
        );
        await manager.save(
          manager.create(ChatMember, {
            chatId: chat.id,
            userId: fullUser.id,
            role: ChatMemberRole.ADMIN,
          }),
        );
        return manager.save(
          manager.create(Event, {
            title: dto.title,
            description: dto.description,
            space: dto.space,
            customLocation: dto.customLocation ?? null,
            bannerUrl: dto.bannerUrl ?? null,
            dateTime: new Date(dto.dateTime),
            creator: fullUser,
            status: canPublish ? EventStatus.APPROVED : EventStatus.PENDING,
            participants: [],
            checkedInUserIds: [],
            chatId: chat.id,
          }),
        );
      },
    );

    if (savedEvent.status === EventStatus.PENDING) {
      await this.notifService.notifyAdmins(
        'Evento aguardando aprovação',
        `"${savedEvent.title}" foi sugerido por ${fullUser.nickname || fullUser.name}.`,
        { type: 'event', eventId: savedEvent.id, pending: true },
        [UserRole.ADMIN, UserRole.MODERATOR],
      );
    } else {
      await this.announceEvent(savedEvent);
    }
    return presentEvent(savedEvent);
  }

  async findAllForAdmin() {
    const events = await this.eventRepository.find({
      where: { status: Not(EventStatus.REPROVED) },
      order: { dateTime: 'ASC' },
      relations: ['creator'],
    });
    return events.map(presentEvent);
  }

  async update(id: string, dto: UpdateEventDto, reqUser: AuthenticatedUser) {
    const event = await this.eventRepository.findOne({
      where: { id },
      relations: ['creator'],
    });

    if (!event) throw new NotFoundException('Evento não encontrado');

    if (reqUser.role !== UserRole.ADMIN) {
      if (event.creator.id !== reqUser.userId) {
        throw new ForbiddenException(
          'Você só pode editar seus próprios eventos.',
        );
      }
      event.status = EventStatus.PENDING;
    }

    if (dto.title !== undefined) event.title = dto.title;
    if (dto.description !== undefined) event.description = dto.description;
    if (dto.space !== undefined) event.space = dto.space;
    if (dto.customLocation !== undefined) {
      event.customLocation = dto.customLocation;
    }
    if (dto.bannerUrl !== undefined) event.bannerUrl = dto.bannerUrl;
    if (
      dto.dateTime !== undefined &&
      new Date(dto.dateTime).getTime() !== new Date(event.dateTime).getTime()
    ) {
      event.dateTime = new Date(dto.dateTime);
      event.reminder24hSentAt = null;
      event.reminder1hSentAt = null;
    }

    return presentEvent(await this.eventRepository.save(event));
  }

  async toggleParticipation(eventId: string, userId: string) {
    const event = await this.eventRepository.findOne({
      where: { id: eventId },
    });

    if (!event) throw new NotFoundException('Evento não encontrado');
    if (event.status !== EventStatus.APPROVED) {
      throw new BadRequestException(
        'Só é possível participar de eventos aprovados.',
      );
    }

    const { chatId } = event;
    const left = await this.eventRepository.manager.transaction(
      async (manager) => {
        const removed = await manager
          .createQueryBuilder()
          .delete()
          .from(PARTICIPANTS_TABLE)
          .where({ eventId, userId })
          .execute();
        if (removed.affected) {
          if (chatId) await manager.delete(ChatMember, { chatId, userId });
          return true;
        }

        await manager
          .createQueryBuilder()
          .insert()
          .into(PARTICIPANTS_TABLE)
          .values({ eventId, userId })
          .orIgnore()
          .execute();
        if (chatId && !(await manager.existsBy(ChatMember, { chatId, userId })))
          await manager.insert(ChatMember, {
            chatId,
            userId,
            role: ChatMemberRole.MEMBER,
          });
        return false;
      },
    );
    if (left && chatId) {
      this.notificationsGateway.removeFromChatRoom(chatId, userId);
    }

    return presentEvent(
      await this.eventRepository.findOneOrFail({
        where: { id: eventId },
        relations: ['participants'],
      }),
    );
  }

  async checkIn(eventId: string, userId: string) {
    const event = await this.eventRepository.findOne({
      where: { id: eventId },
      relations: ['participants'],
    });

    if (!event) throw new NotFoundException('Evento não encontrado');

    if (event.status !== EventStatus.APPROVED) {
      throw new BadRequestException('Este evento não está disponível.');
    }

    if (!event.participants.some((p) => p.id === userId)) {
      throw new ForbiddenException(
        'Confirme sua presença no evento antes do check-in.',
      );
    }

    const now = Date.now();
    const startsAt = new Date(event.dateTime).getTime();
    if (now < startsAt) {
      throw new BadRequestException(
        'O check-in só é permitido no horário de início.',
      );
    }
    if (now > startsAt + CHECK_IN_WINDOW_MS) {
      throw new BadRequestException('O período de check-in já foi encerrado.');
    }

    await this.eventRepository.manager.transaction(async (manager) => {
      const [, registered] = await manager.query<[unknown[], number]>(
        `UPDATE event
         SET "checkedInUserIds" = concat_ws(',', NULLIF("checkedInUserIds", ''), $2::text)
         WHERE id = $1
           AND $2::text <> ALL(string_to_array(COALESCE("checkedInUserIds", ''), ','))`,
        [eventId, userId],
      );
      if (!registered) {
        throw new BadRequestException(
          'Check-in já realizado para este evento.',
        );
      }
      await manager.increment(User, { id: userId }, 'participation', 1);
    });
    const user = await this.userRepository.findOne({ where: { id: userId } });
    if (user) {
      // 1. Gatilho por quantidade total acumulada: evento.checkin.X
      await this.achievementsService.checkAndAwardByCondition(
        userId,
        'evento.checkin',
        user.participation,
      );
    }

    // 2. Conquista específica vinculada a este evento (ID único)
    try {
      const linkedAchievement = await this.achievementRepository.findOne({
        where: { linkedEvent: { id: eventId } },
      });

      if (linkedAchievement) {
        await this.achievementsService.awardToUsers(
          [userId],
          linkedAchievement.id,
        );
      }
    } catch (error) {
      this.logger.error(
        'Erro ao processar conquista de evento',
        error instanceof Error ? error.stack : undefined,
      );
    }

    return { message: 'Check-in realizado com sucesso.' };
  }

  async findAllApproved() {
    await this.autoUpdateConcludedEvents();
    const events = await this.eventRepository.find({
      where: { status: EventStatus.APPROVED },
      order: { dateTime: 'ASC' },
      relations: ['creator', 'participants'],
    });
    return events.map(presentEvent);
  }

  async findPending() {
    const events = await this.eventRepository.find({
      where: { status: EventStatus.PENDING },
      order: { createdAt: 'DESC' },
      relations: ['creator'],
    });
    return events.map(presentEvent);
  }

  async approve(eventId: string) {
    const event = await this.eventRepository.findOne({
      where: { id: eventId },
      relations: ['creator'],
    });
    if (!event) throw new NotFoundException('Evento não encontrado');
    if (event.status === EventStatus.APPROVED) return presentEvent(event);

    event.status = EventStatus.APPROVED;
    event.rejectionReason = null;
    await this.eventRepository.save(event);

    if (event.creator) {
      await this.notifService.sendToUser(
        event.creator.id,
        'Evento aprovado!',
        `Seu evento "${event.title}" foi aprovado e já está na agenda.`,
        'check',
        'ALERT',
        { type: 'event', eventId: event.id },
      );
    }
    await this.announceEvent(event);
    return presentEvent(event);
  }

  private announceEvent(event: Event) {
    return this.notifService.broadcast(
      'Novo Evento!',
      `O evento "${event.title}" foi confirmado!`,
      'calendar',
      { type: 'event', eventId: event.id },
    );
  }

  @Cron(CronExpression.EVERY_10_MINUTES)
  async runScheduledTasks() {
    try {
      await this.autoUpdateConcludedEvents();
      await this.sendReminders();
    } catch (error) {
      this.logger.error(
        'Erro nas tarefas agendadas de eventos',
        error instanceof Error ? error.stack : undefined,
      );
    }
  }

  async sendReminders(now: Date = new Date()) {
    const upcoming = await this.eventRepository.find({
      where: {
        status: EventStatus.APPROVED,
        dateTime: Between(now, new Date(now.getTime() + 24 * 60 * 60 * 1000)),
      },
      relations: ['participants'],
    });

    for (const event of upcoming) {
      const kind = dueReminder(event, now);
      if (!kind) continue;

      // Marca antes de enviar: se o push falhar, perdemos um lembrete em vez de mandar em dobro
      await this.eventRepository.update(
        event.id,
        kind === '1h'
          ? {
              reminder1hSentAt: now,
              reminder24hSentAt: event.reminder24hSentAt ?? now,
            }
          : { reminder24hSentAt: now },
      );
      await this.notifService.sendToUsers(
        event.participants.map((p) => p.id),
        kind === '1h' ? 'Começa em 1 hora!' : 'É amanhã!',
        kind === '1h'
          ? `"${event.title}" começa daqui a pouco. Bora?`
          : `Lembrete: "${event.title}" acontece nas próximas 24h.`,
        'calendar',
        { type: 'event', eventId: event.id },
      );
    }
  }

  private async autoUpdateConcludedEvents() {
    const now = new Date();
    const sixHoursAgo = new Date(now.getTime() - 6 * 60 * 60 * 1000);

    const expiredEvents = await this.eventRepository.find({
      where: {
        status: EventStatus.APPROVED,
        dateTime: LessThan(sixHoursAgo),
      },
    });

    if (expiredEvents.length > 0) {
      // Uso do for...of no lugar de forEach para respeitar a assincronia do await
      for (const event of expiredEvents) {
        event.status = EventStatus.CONCLUDED;

        // Remove os membros e deleta o chat vinculado
        if (event.chatId) {
          await this.chatMemberRepository.delete({ chatId: event.chatId });
          await this.chatRepository.delete({ id: event.chatId });

          // 👇 RESOLVE O ERRO DE TIPAGEM AQUI 👇
          event.chatId = null;
        }
      }
      await this.eventRepository.save(expiredEvents);
    }
  }

  async reprove(eventId: string, reason: string) {
    const event = await this.eventRepository.findOne({
      where: { id: eventId },
      relations: ['creator'],
    });
    if (!event) throw new NotFoundException('Evento não encontrado');

    event.status = EventStatus.REPROVED;
    event.rejectionReason = reason;
    const saved = await this.eventRepository.save(event);

    if (event.creator) {
      await this.notifService.sendToUser(
        event.creator.id,
        'Evento não aprovado',
        reason
          ? `"${event.title}" não foi aprovado: ${reason}`
          : `"${event.title}" não foi aprovado.`,
        'x-circle',
        'ALERT',
        { type: 'event', eventId: event.id },
      );
    }
    return presentEvent(saved);
  }

  async remove(id: string, reqUser: AuthenticatedUser) {
    const event = await this.eventRepository.findOne({
      where: { id },
      relations: ['creator'],
    });

    if (!event) throw new NotFoundException('Evento não encontrado');

    if (reqUser.role === UserRole.ADMIN) {
      // Se o ADMIN excluir manualmente, apaga membros e o chat
      if (event.chatId) {
        await this.chatMemberRepository.delete({ chatId: event.chatId });
        await this.chatRepository.delete({ id: event.chatId });
      }
      return presentEvent(await this.eventRepository.remove(event));
    } else {
      if (event.creator.id !== reqUser.userId) {
        throw new ForbiddenException('Não autorizado.');
      }

      // Se o organizador cancelar o evento, apagamos o chat também
      if (event.chatId) {
        await this.chatMemberRepository.delete({ chatId: event.chatId });
        await this.chatRepository.delete({ id: event.chatId });

        // 👇 RESOLVE O ERRO DE TIPAGEM AQUI 👇
        event.chatId = null;
      }

      event.status = EventStatus.REPROVED;
      event.rejectionReason = 'Cancelado pelo organizador.';
      return presentEvent(await this.eventRepository.save(event));
    }
  }
}
