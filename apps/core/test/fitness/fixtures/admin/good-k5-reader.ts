// FIXTURE (never imported): a k5 reader that names only _k5 views. The fitness rule must NOT flag it.
export const OK =
  'SELECT day FROM tel.v_dual_buyer_live_k5 UNION ALL SELECT day_utc FROM fb.v_feedback_daily_k5';
