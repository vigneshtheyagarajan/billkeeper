import { CURRENCY_EXPONENTS } from "./money.js";

export interface CurrencyInfo {
  readonly code: string;
  readonly name: string;
  readonly symbol: string;
  readonly exponent: number;
}

const NAMES: Readonly<Record<string, { name: string; symbol: string }>> = {
  USD: { name: "US dollar", symbol: "$" },
  EUR: { name: "Euro", symbol: "€" },
  GBP: { name: "Pound sterling", symbol: "£" },
  JPY: { name: "Japanese yen", symbol: "¥" },
  CAD: { name: "Canadian dollar", symbol: "CA$" },
  AUD: { name: "Australian dollar", symbol: "A$" },
  CHF: { name: "Swiss franc", symbol: "CHF" },
  SEK: { name: "Swedish krona", symbol: "kr" },
  NOK: { name: "Norwegian krone", symbol: "kr" },
  DKK: { name: "Danish krone", symbol: "kr" },
  INR: { name: "Indian rupee", symbol: "₹" },
  BRL: { name: "Brazilian real", symbol: "R$" },
  MXN: { name: "Mexican peso", symbol: "MX$" },
  KRW: { name: "South Korean won", symbol: "₩" },
  KWD: { name: "Kuwaiti dinar", symbol: "KD" },
  BHD: { name: "Bahraini dinar", symbol: "BD" },
  SGD: { name: "Singapore dollar", symbol: "S$" },
  NZD: { name: "New Zealand dollar", symbol: "NZ$" },
  PLN: { name: "Polish zloty", symbol: "zł" },
};

/** Every currency Billkeeper can bill in, with how many decimal places its minor unit has. */
export function listCurrencies(): CurrencyInfo[] {
  return Object.entries(CURRENCY_EXPONENTS)
    .map(([code, exponent]) => ({ code, exponent, name: NAMES[code]?.name ?? code, symbol: NAMES[code]?.symbol ?? code }))
    .sort((a, b) => a.code.localeCompare(b.code));
}

export function currencyInfo(code: string): CurrencyInfo | undefined {
  return listCurrencies().find((c) => c.code === code.toUpperCase());
}
