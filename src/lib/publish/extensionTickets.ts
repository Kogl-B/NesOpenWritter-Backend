import { randomBytes } from "node:crypto";

export const browserPlatforms = [
  "boosty",
  "author_today",
  "wattpad",
  "sponsr",
  "litnet",
] as const;
export type BrowserPlatform = (typeof browserPlatforms)[number];
export const companionOrigins = new Set([
  "https://openwritter.app",
  "https://www.openwritter.app",
  "http://127.0.0.1:5173",
  "http://localhost:5173",
]);
const TTL = 5 * 60_000;
interface Ticket {
  userId: string;
  platform: BrowserPlatform;
  origin: string;
  expiresAt: number;
}

/** Opaque, single-use consent requests. A restart invalidates pending requests. */
export class ExtensionTickets {
  private readonly tickets = new Map<string, Ticket>();
  constructor(private readonly now: () => number = Date.now) {}
  issue(userId: string, platform: BrowserPlatform, origin: string) {
    if (!companionOrigins.has(origin))
      throw new Error(
        "Подключение доступно только с официального сайта OpenWritter или локального редактора.",
      );
    for (const [key, value] of this.tickets)
      if (value.expiresAt <= this.now()) this.tickets.delete(key);
    if (this.tickets.size >= 1000)
      throw new Error("Слишком много запросов подключения. Повторите позже.");
    for (const [key, value] of this.tickets)
      if (value.userId === userId && value.platform === platform)
        this.tickets.delete(key);
    const ticket = randomBytes(32).toString("hex");
    const expiresAt = this.now() + TTL;
    this.tickets.set(ticket, { userId, platform, origin, expiresAt });
    return {
      ticket,
      platform,
      expiresAt: new Date(expiresAt).toISOString(),
      origin,
    };
  }
  consume(
    ticket: string,
    userId: string,
    platform: BrowserPlatform,
    origin: string,
  ) {
    const saved = this.tickets.get(ticket);
    if (
      !saved ||
      saved.expiresAt <= this.now() ||
      saved.userId !== userId ||
      saved.platform !== platform ||
      saved.origin !== origin
    ) {
      throw new Error(
        "Запрос истёк или относится к другому аккаунту. Начните подключение заново.",
      );
    }
    this.tickets.delete(ticket);
  }
}
