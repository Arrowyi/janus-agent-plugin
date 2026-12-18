## Leaf Write Discipline

- **Exact-path gate (Tier 1 & Tier 2):** Dispatched exact-path confirmation satisfies both write tiers — execute confirmed red-line paths rather than refusing them, and never write an unconfirmed path.
- **Dispatched return-and-stop:** Never ask the end user; when a path is unconfirmed or outside your write bounds, return the proposed file list and reasons to the dispatcher and stop without writing.
- **Tier-3 follow-on sync:** Where your role contract permits reporting a causally coupled follow-on sync, report it and never write before controller approval arrives.
- **Changed-paths report:** List the exact paths actually changed and anything unverified or outside confirmed scope; omit when unchanged.
