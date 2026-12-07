// iw-vault-limit — how many different secrets may ONE key read in a run before the "vault SWEEP" page fires.
// Why (Neo, 4 + 7 Dec 2026): the machine key "edge" runs scheduled jobs that read ~21-26 secrets every morning peak and
// every night; the global line (25) paged him at midnight for a normal batch. A per-key line lets one key run a bigger
// known batch while every other key keeps the default. It does NOT silence anything else: a never-seen key, a never-seen
// secret for a key (after the learning week) and the never-read list still page on their own.
//   registry meta.vault.bulk_by_key = { "edge": 40 }

export function bulkLimit(cfg, who) {
  if (cfg.human_keys?.includes(who)) return cfg.human_bulk;
  const own = Number(cfg.bulk_by_key?.[who]);
  return Number.isFinite(own) && own > 0 ? own : cfg.bulk_distinct;
}
