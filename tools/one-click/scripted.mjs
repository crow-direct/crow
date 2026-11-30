export function scriptedQuery(script) {
  return ({ prompt, options }) => {
    let closed = false;
    const effort = () => ({ effort: { level: options.effort ?? script.defaultEffort ?? null } });
    const hooks = async (name) => {
      for (const matcher of options.hooks?.[name] ?? []) for (const fn of matcher.hooks ?? []) await fn(effort());
    };
    async function* play() {
      const inbox = prompt[Symbol.asyncIterator]();
      for (const [n, turn] of (script.turns ?? []).entries()) {
        const next = await inbox.next();
        if (next.done || closed) return;
        if (n === 0) yield { ...script.init, type: 'system', subtype: 'init' };
        for (const [i, step] of (turn.steps ?? []).entries()) {
          if (closed) return;
          const id = `toolu_scripted_${n}_${i}`;
          yield { type: 'assistant', message: { content: [{ type: 'tool_use', id, name: step.tool, input: step.input ?? {} }] } };
          await hooks('PreToolUse');
          let text = String(step.result ?? '');
          if (step.ask !== false) {
            const answer = await options.canUseTool(step.tool, step.input ?? {}, { toolUseID: id, signal: new AbortController().signal });
            if (answer.behavior !== 'allow') text = String(answer.message ?? 'denied');
          }
          yield { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: text }] } };
        }
        await hooks('Stop');
        yield { ...turn.result, type: 'result' };
      }
    }
    const run = play();
    return Object.assign(run, {
      interrupt: async () => {
        closed = true;
      },
      close: () => {
        closed = true;
      },
    });
  };
}
