import { User } from './entities/user.entity';

export const PUBLIC_USER_FIELDS = {
  id: true,
  name: true,
  nickname: true,
  avatarUrl: true,
} as const;

export type PublicUser = Pick<User, keyof typeof PUBLIC_USER_FIELDS>;

export function publicUser(user: PublicUser): PublicUser;
export function publicUser(
  user: PublicUser | null | undefined,
): PublicUser | null;
export function publicUser(user: PublicUser | null | undefined) {
  if (!user) return null;
  return {
    id: user.id,
    name: user.name,
    nickname: user.nickname,
    avatarUrl: user.avatarUrl,
  };
}
