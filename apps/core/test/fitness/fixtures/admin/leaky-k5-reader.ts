// FIXTURE (never imported): a file named like a k5 reader that reads the raw materialised view and a non-k5 view. The fitness rule MUST flag it.
export const LEAKY = 'SELECT day, paid_orders FROM tel.mv_dual_buyer_live JOIN fb.v_feedback_daily ON true';
