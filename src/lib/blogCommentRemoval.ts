export type BlogCommentRemover = 'user' | 'author' | 'admin' | 'moderator';

export function blogCommentRemover({ writer, author, admin, moderator }: {
  writer: boolean;
  author: boolean;
  admin: boolean;
  moderator: boolean;
}): BlogCommentRemover | null {
  if (writer) return 'user';
  if (author) return 'author';
  if (admin) return 'admin';
  if (moderator) return 'moderator';
  return null;
}
