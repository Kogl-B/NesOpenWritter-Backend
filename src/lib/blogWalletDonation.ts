import type { BlogWalletDonation } from '@prisma/client';
import { prisma } from './prisma.js';
import { readBlogStudio } from './blogStudio.js';
import { blogSettlement } from './blogSettlement.js';
import { lockWallets, WALLET_DEBT_ERROR } from './wallet.js';

export interface WalletDonationInput {
  requestId: string;
  amountCents: number;
  note: string;
}

export type DonationTarget = { postId: string } | { authorId: string; goalId?: string };

function replay(receipt: BlogWalletDonation, target: DonationTarget, input: WalletDonationInput) {
  const sameTarget = 'postId' in target ? receipt.postId === target.postId
    : receipt.postId === null && receipt.authorId === target.authorId && receipt.goalId === (target.goalId ?? null);
  return sameTarget && receipt.amountCents === input.amountCents && receipt.note === input.note
    ? { receipt }
    : { status: 409, error: 'Этот перевод уже использован с другими параметрами.' };
}

export async function previousBlogDonation(senderId: string, target: DonationTarget, input: WalletDonationInput) {
  const receipt = await prisma.blogWalletDonation.findUnique({
    where: { senderId_requestId: { senderId, requestId: input.requestId } },
  });
  return receipt ? replay(receipt, target, input) : null;
}

export async function transferBlogDonation(senderId: string, recipientId: string, target: DonationTarget, input: WalletDonationInput) {
  if (senderId === recipientId) return { status: 400, error: 'Перевод самому себе недоступен.' };
  return prisma.$transaction(async (tx) => {
    const wallets = await lockWallets(tx, [senderId, recipientId]);
    const old = await tx.blogWalletDonation.findUnique({
      where: { senderId_requestId: { senderId, requestId: input.requestId } },
    });
    if (old) return replay(old, target, input);
    if (wallets.length !== 2) return { status: 404, error: 'Получатель не найден.' };
    let title: string;
    if ('postId' in target) {
      const [post] = await tx.$queryRaw<Array<{ title: string }>>`
        SELECT title FROM blog_posts WHERE id = ${target.postId} AND "authorId" = ${recipientId}
          AND published AND audience <> 'self' FOR SHARE
      `;
      if (!post) return { status: 404, error: 'Запись не найдена.' };
      title = post.title;
    } else {
      const [profile] = await tx.$queryRaw<Array<{ studio: unknown }>>`
        SELECT studio FROM blog_profiles WHERE "authorId" = ${recipientId} FOR SHARE
      `;
      if (!readBlogStudio(profile?.studio).allowDonations) return { status: 403, error: 'Автор отключил донаты.' };
      title = 'Поддержка блога';
      if (target.goalId) {
        const [goal] = await tx.$queryRaw<Array<{ title: string }>>`
          SELECT title FROM blog_goals WHERE id = ${target.goalId} AND "authorId" = ${recipientId} AND active FOR SHARE
        `;
        if (!goal) return { status: 404, error: 'Эта цель недоступна.' };
        title = goal.title;
      }
    }
    const debit = BigInt(input.amountCents);
    const { feeCents, netCents } = blogSettlement(input.amountCents);
    const sender = wallets.find((wallet) => wallet.id === senderId)!;
    if (sender.aiBalanceCents < 0) return { status: 409, error: WALLET_DEBT_ERROR };
    if (sender.walletBalanceCents < debit) {
      return { status: 409, error: 'На кошельке OpenWritter недостаточно BYN.' };
    }
    await tx.user.update({ where: { id: senderId }, data: { walletBalanceCents: { decrement: debit } }, select: { id: true } });
    await tx.user.update({ where: { id: recipientId }, data: { walletBalanceCents: { increment: BigInt(netCents) } }, select: { id: true } });
    const receipt = await tx.blogWalletDonation.create({
      data: {
        ...input, feeCents, senderId, authorId: recipientId, postTitle: title,
        postId: 'postId' in target ? target.postId : null,
        goalId: 'authorId' in target ? target.goalId : undefined,
      },
    });
    return { receipt };
  });
}
