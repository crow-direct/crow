export const MAX_PRICE_UNITS = '1000000000';
export const MAX_ADJUDICATION_FEE_UNITS = '5000000';

export const CHECK_TYPES = ['csv_columns_exact', 'row_count_range', 'unique_key', 'null_rate_max', 'regex_match_rate_min', 'hidden_characters_max', 'reference_row_match_min', 'json_schema'] as const;
export const CHECKS_RULE = { types: CHECK_TYPES, min: 1, max: 10, requiredAtLeast: 1 };

export const WINDOWS = { maxCreatedAheadSec: 60, minFundingLeftSec: 60, maxDeliverWithinSec: 604_800, maxJudgingSec: 3600, maxAdjudicatorAcceptSec: 120 };

export interface BuyerLimits {
  open: number;
  perSellerOpen: number;
  perDay: number;
  perSellerPerHour: number;
  perSellerPerDay: number;
  perClientPerMinute: number;
  perClientPerHour: number;
}
export const BUYER_LIMITS: BuyerLimits = { open: 30, perSellerOpen: 5, perDay: 50, perSellerPerHour: 3, perSellerPerDay: 10, perClientPerMinute: 6, perClientPerHour: 60 };
