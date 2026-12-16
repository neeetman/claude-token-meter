# token-meter

A Claude Code mod that shows how fast the model answers and what each turn costs in tokens.

- **Band above the prompt**: live tok/s (an estimate while streaming, the API's count once a response ends), time to first token, output with an estimated thinking share, total tokens and turn time, plus a **Details** button.
- **Detail pane** (`/token-meter`): a tok/s chart of recent responses with peak and averages; the last turn's timings, input / cache write / cache read / output and cache hit rate; session totals including subagent tokens; a table of recent turns. `/token-meter-reset` clears the session totals.

tok/s is output tokens divided by the time from the response's first byte to its end, per request. Requests shorter than 0.4 s, under 32 output tokens or above 1000 tok/s are left out of the speed figures. Thinking tokens are estimated from the streamed text, since the API reports output as one number.

## Install

At the prompt of a terminal session:

```
/plugin install token-meter --marketplace neeetman/claude-token-meter
```

Answer `y` to add the marketplace, then pick a scope.

From a shell:

```
claude plugin install token-meter --marketplace neeetman/claude-token-meter
```

In the desktop app: click + next to the prompt box, then Plugins, Add marketplace with `neeetman/claude-token-meter`, then Add plugin.

## License

MIT
