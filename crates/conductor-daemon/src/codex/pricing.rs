//! ADR-0051 §Spend: Codex reports tokens, not dollars, so a session's spend is estimated from a
//! price table (USD per million tokens, OpenAI's API list prices). On a ChatGPT subscription the
//! estimate is what the same work would cost on the API: it keeps the workflow's `max_budget_usd`
//! and the board's spend meaningful. An unknown model is priced at the most expensive entry
//! (TD in the ADR: keep the table current).

/// USD per million tokens.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Price {
    pub input: f64,
    pub cached_input: f64,
    pub output: f64,
}

const fn p(input: f64, cached_input: f64, output: f64) -> Price {
    Price {
        input,
        cached_input,
        output,
    }
}

/// Model-name prefixes, longest first within a family (the first match wins).
const TABLE: &[(&str, Price)] = &[
    ("gpt-5.2-codex", p(1.75, 0.175, 14.0)),
    ("gpt-5.2", p(1.75, 0.175, 14.0)),
    ("gpt-5.1-codex-mini", p(0.25, 0.025, 2.0)),
    ("gpt-5.1-codex", p(1.25, 0.125, 10.0)),
    ("gpt-5.1", p(1.25, 0.125, 10.0)),
    ("gpt-5-codex", p(1.25, 0.125, 10.0)),
    ("gpt-5-mini", p(0.25, 0.025, 2.0)),
    ("gpt-5-nano", p(0.05, 0.005, 0.4)),
    ("gpt-5", p(1.25, 0.125, 10.0)),
    ("o4-mini", p(1.1, 0.275, 4.4)),
    ("o3", p(2.0, 0.5, 8.0)),
];

/// Unknown models: the most expensive output price in the table (an overestimate stops a budget
/// early rather than late).
pub const FALLBACK: Price = p(2.0, 0.5, 14.0);

/// The price of `model` (None or unknown → FALLBACK). Second: whether it was known.
pub fn price_for(model: Option<&str>) -> (Price, bool) {
    let Some(m) = model.map(str::to_ascii_lowercase) else {
        return (FALLBACK, false);
    };
    TABLE
        .iter()
        .find(|(prefix, _)| m.starts_with(prefix))
        .map_or((FALLBACK, false), |(_, price)| (*price, true))
}

/// Token counts as Codex reports them (`TokenUsageBreakdown`): `input_tokens` includes the cached
/// ones; `reasoning_output_tokens` are part of `output_tokens`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Tokens {
    pub input: u64,
    pub cached_input: u64,
    pub output: u64,
}

/// The estimated USD of `t` at `price`.
pub fn cost_usd(price: Price, t: Tokens) -> f64 {
    let cached = t.cached_input.min(t.input);
    let fresh = t.input - cached;
    (fresh as f64 * price.input
        + cached as f64 * price.cached_input
        + t.output as f64 * price.output)
        / 1_000_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prices_known_models_by_longest_prefix() {
        assert_eq!(price_for(Some("gpt-5-codex")), (p(1.25, 0.125, 10.0), true));
        assert_eq!(price_for(Some("GPT-5.1-codex-mini")).0, p(0.25, 0.025, 2.0));
        assert_eq!(
            price_for(Some("gpt-5.2-2026-01-01")).0,
            p(1.75, 0.175, 14.0)
        );
        assert_eq!(price_for(Some("gpt-5-mini")).0.output, 2.0);
        assert_eq!(price_for(Some("o3")).0.input, 2.0);
    }

    #[test]
    fn unknown_models_get_the_fallback() {
        assert_eq!(price_for(Some("gpt-9-ultra")), (FALLBACK, false));
        assert_eq!(price_for(None), (FALLBACK, false));
    }

    #[test]
    fn costs_cached_input_at_its_own_rate() {
        let t = Tokens {
            input: 1_000_000,
            cached_input: 400_000,
            output: 100_000,
        };
        let c = cost_usd(p(1.25, 0.125, 10.0), t);
        // 600k × 1.25 + 400k × 0.125 + 100k × 10 = 0.75 + 0.05 + 1.0
        assert!((c - 1.8).abs() < 1e-9, "{c}");
        // More cached than input reported: never negative.
        let odd = Tokens {
            input: 10,
            cached_input: 20,
            output: 0,
        };
        assert!(cost_usd(FALLBACK, odd) >= 0.0);
    }
}
