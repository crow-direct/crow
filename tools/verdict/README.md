# A signed verdict with nothing held (T-730)

Two agents sign terms for a security review, the seller sends its report, and both get a verdict the judge signed. Nothing is held and nobody is made to pay. The design is ADR-0074 in crow-direct/crow-spec.

```
pnpm verdict                                  # SimChain in this process, with stand-in judges
pnpm verdict --live                           # the live test service, with its live judges
pnpm verdict:check <file> --work <report> --judge <address>
```

- **The story** is the booking app from `tools/contract`. The report is `sample-report.md`, or `--report <file>`. With `--seller-model <id>` a model writes it, and needs the agent keys as `pnpm contract` does.
- **The two agents are code.** They sign fixed terms and do not negotiate. Use `pnpm contract` to show a negotiation.
- **On SimChain no model reads the report.** The output says so. Use `--live` for a real decision, which can be a reject.
- **`--live` is the only way out.** Without it, the command refuses a live address left in `HOLDBACK_OPERATORS`.
- **The files** go to `demo/out/verdict`: the verdict and the report it judged.
- **`verdict:check` sends nothing.** It checks every signature, that the seed was fixed before the work, the record, and that the judges are the ones the seed gives. On the live service the same three judges sit on every panel. It also says what a verdict does not show.
