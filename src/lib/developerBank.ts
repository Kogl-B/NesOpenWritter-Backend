import type { BankAccount } from "./billingPolicy.js";
/** Recipient supplied by the developer; BIC and bank name verified against NBRB's active registry. */
export const DEVELOPER_BANK_ACCOUNT: BankAccount = {
  id: "64c4c62e-822b-4ce2-a8a3-5472d61bfcde",
  label: "Альфа-Банк Беларусь · МИР",
  currency: "BYN",
  recipient: "HLEB KARABACH",
  details:
    "Карта: 9112 3810 5606 3209\nIBAN: BY04 ALFA 3014 30ZS 4400 1027 0000\nБанк: ЗАО «Альфа-Банк», Республика Беларусь, г. Минск\nБИК / SWIFT: ALFABY2X",
  instructions:
    "Телефон: +375 25 707 28 00\nTelegram: https://t.me/UsadbaPictara\nПришлите номер заявки и подтверждение перевода. Зачисление производится после проверки фактического поступления.",
  enabled: true,
};
