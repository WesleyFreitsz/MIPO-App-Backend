import { Repository } from 'typeorm';
import { Friendship, FriendshipStatus } from './entities/friendship.entity';

export async function findBlockedUserIds(
  friendshipRepository: Repository<Friendship>,
  userId: string,
) {
  const rows = await friendshipRepository.find({
    where: [
      { userId, status: FriendshipStatus.BLOCKED },
      { friendId: userId, status: FriendshipStatus.BLOCKED },
    ],
    select: { userId: true, friendId: true },
    loadEagerRelations: false,
  });
  return new Set(
    rows.map((row) => (row.userId === userId ? row.friendId : row.userId)),
  );
}
