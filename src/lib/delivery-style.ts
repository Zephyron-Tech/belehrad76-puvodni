/**
 * Výrazné rozlišení způsobu doručení v balicí stanici a na štítcích (balí se i bez brýlí):
 * velký nápis + tmavá barva + tvar značky. Nápis je hlavní, barva jen pomáhá (černobílý tisk).
 */
export type PackDelivery = "PACKETA" | "PICKUP" | "SHIPPING";

export const DELIVERY_STYLE: Record<PackDelivery, { word: string; sub: string; hex: string; rgb: [number, number, number]; mark: string }> = {
  PACKETA: { word: "ZÁSILKOVNA", sub: "pošta – výdejní místo", hex: "#b91c1c", rgb: [0.725, 0.11, 0.11], mark: "■" },
  PICKUP: { word: "FAČR", sub: "osobní převzetí", hex: "#1d4ed8", rgb: [0.114, 0.306, 0.847], mark: "▲" },
  SHIPPING: { word: "KURÝR", sub: "rozvoz kurýrem", hex: "#15803d", rgb: [0.082, 0.502, 0.239], mark: "●" },
};
