import type { SessionUpdate } from '@agentclientprotocol/sdk';
import { AcpTranscriptParser, type NormalizedEvent } from '@emdash/core/runtimes/acp/api';
import { describe, expect, it } from 'vitest';
import { enrichClaudeUpdate, parseTaskNotification } from './acp-transform';

// Shape and text from the reported conversation; identifiers are replaced.
const monitor = `<task-notification>
<task-id>monitor-1</task-id>
<summary>Monitor event: "main benchmark step results"</summary>
<event>[Monitor expired after 30m with 12 events delivered. Re-arm it if you still need the watch.]</event>
</task-notification>`;

function raw(text: string): SessionUpdate {
  return { sessionUpdate: 'user_message_chunk', content: { type: 'text', text } };
}

function taskEnvelope(body: string): string {
  return `<task-notification>${body}</task-notification>`;
}

const completedAgentFixture = `<task-notification>
<task-id>ad4183811a73925b1</task-id>
<tool-use-id>toolu_01RQmA5uXg2iCrEGreNMbBjo</tool-use-id>
<output-file>/tmp/claude-1000/project/session/tasks/ad4183811a73925b1.output</output-file>
<status>completed</status>
<summary>Agent "Extract captures" finished</summary>
<note>A task-notification fires each time this agent stops with no live background children of its own.</note>
<result>Agent reply</result>
<usage><subagent_tokens>150595</subagent_tokens><tool_uses>12</tool_uses><duration_ms>42999</duration_ms></usage>
</task-notification>`;

const richAgentFixture = completedAgentFixture.replace(
  '<result>Agent reply</result>',
  `<result>| name | value |
| --- | --- |
| one | two |

\`\`\`tsx
const value: Result<T, E> = input;
// < is literal text
\`\`\`
<!-- literal HTML comment -->
Literal </result> followed by more prose.</result>`
);

const shellFixture = `<task-notification>
<task-id>shell-task</task-id>
<tool-use-id>bash-tool</tool-use-id>
<output-file></output-file>
<status>stopped</status>
<summary>Background shell stopped</summary>
<note>The shell was stopped.</note>
</task-notification>`;

function realFormatVariants(fixture: string): string[] {
  return [fixture, fixture.replaceAll('\n', '\r\n'), fixture.replaceAll('\n', '')];
}

function enrich(text: string, extra: Partial<Extract<NormalizedEvent, { kind: 'message' }>> = {}) {
  const message: NormalizedEvent = {
    kind: 'message',
    role: 'user',
    messageId: null,
    text,
    ...extra,
  };
  return { message, result: enrichClaudeUpdate(message, raw(text)) };
}

describe('Claude background notifications', () => {
  it.each(realFormatVariants(completedAgentFixture))(
    'parses a completed agent with usage in every field layout',
    (text) => {
      expect(enrich(text).result).toEqual({
        kind: 'subagent_update',
        agentId: 'ad4183811a73925b1',
        toolCallId: 'toolu_01RQmA5uXg2iCrEGreNMbBjo',
        status: 'completed',
        summary: 'Agent "Extract captures" finished',
        outputFile: '/tmp/claude-1000/project/session/tasks/ad4183811a73925b1.output',
      });
    }
  );

  it.each(realFormatVariants(richAgentFixture))(
    'preserves rich markdown and tag-like result text in every field layout',
    (text) => {
      expect(enrich(text).result).toMatchObject({
        kind: 'subagent_update',
        agentId: 'ad4183811a73925b1',
        toolCallId: 'toolu_01RQmA5uXg2iCrEGreNMbBjo',
        status: 'completed',
      });
    }
  );

  it.each(realFormatVariants(shellFixture))(
    'settles a stopped background shell with an empty output file in every field layout',
    (text) => {
      expect(enrich(text).result).toEqual({
        kind: 'subagent_update',
        agentId: 'shell-task',
        toolCallId: 'bash-tool',
        status: 'failed',
        summary: 'Background shell stopped',
      });
    }
  );

  it('recognizes the reported monitor event without a tool ID or status', () => {
    expect(enrich(monitor).result).toEqual({
      kind: 'notification',
      title: 'Monitor event: "main benchmark step results"',
      text: '[Monitor expired after 30m with 12 events delivered. Re-arm it if you still need the watch.]',
    });
  });

  it('does not turn the reported notification into a user turn or a running agent', () => {
    const parser = new AcpTranscriptParser({
      conversationId: 'report',
      enrich: enrichClaudeUpdate,
    });
    parser.push(raw('Compare performance on main'), 0);
    parser.push(
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Results' } },
      1
    );
    parser.endTurn(2);
    parser.push(raw(monitor), 3);
    expect(parser.activeTurn).toBeNull();
    expect(parser.history).toHaveLength(1);
    expect(parser.history[0].items.map((item) => item.kind)).toEqual([
      'message',
      'message',
      'notification',
    ]);
    expect(parser.agents).toEqual([]);
  });

  it.each(['pending', 'in_progress', 'completed', 'failed'])(
    'preserves known subagent status %s',
    (status) => {
      const text =
        `<task-notification><task-id>a</task-id><tool-use-id>t</tool-use-id>` +
        `<status>${status}</status><summary>Agent update</summary><output-file>/tmp/output</output-file>` +
        '<usage><total_tokens>15</total_tokens><tool_uses>2</tool_uses></usage></task-notification>';
      expect(enrich(text).result).toEqual({
        kind: 'subagent_update',
        agentId: 'a',
        toolCallId: 't',
        status,
        summary: 'Agent update',
        outputFile: '/tmp/output',
      });
    }
  );

  it.each([
    'x < 5 and y <= 10',
    'Result<T, E> and Map<string, number>',
    '<https://example.com>',
    '<![CDATA[x < 5]]>',
    '<!-- comment -->',
    "a < b, it's fine",
  ])('keeps literal result text containing %j', (resultText) => {
    const text = taskEnvelope(`<task-id>a</task-id><result>${resultText}</result>`);
    expect(enrich(text).result).toEqual({
      kind: 'notification',
      title: 'Background task update',
      text: resultText,
    });
  });

  it('keeps literal event text containing a less-than comparison', () => {
    const text = taskEnvelope('<task-id>a</task-id><event>Latency < 100ms</event>');
    expect(enrich(text).result).toEqual({
      kind: 'notification',
      title: 'Background task update',
      text: 'Latency < 100ms',
    });
  });

  it('uses lookahead to preserve same-name text inside a leaf field', () => {
    const resultText = 'Check <result>inner</result>';
    const text = taskEnvelope(`<task-id>a</task-id><result>${resultText}</result>`);
    expect(enrich(text).result).toEqual({
      kind: 'notification',
      title: 'Background task update',
      text: resultText,
    });
  });

  it('closes a leaf before usage after an unclosed same-name tag in prose', () => {
    const text = taskEnvelope(
      '<task-id>a</task-id><tool-use-id>t</tool-use-id><status>completed</status>' +
        '<summary>Done</summary><result>Unclosed <result> tag in prose.</result>' +
        '<usage><total_tokens>15</total_tokens></usage>'
    );
    expect(enrich(text).result).toEqual({
      kind: 'subagent_update',
      agentId: 'a',
      toolCallId: 't',
      status: 'completed',
      summary: 'Done',
    });
  });

  it('treats a stray same-name close after a sibling field as notification text', () => {
    const text = taskEnvelope(
      '<task-id>a</task-id><result>Unclosed <result> here</result>' +
        '<event>Monitor</event></result>'
    );
    expect(enrich(text).result).toEqual({
      kind: 'notification',
      title: 'Background task update',
      text: 'Unclosed <result> here</result><event>Monitor</event>',
    });
  });

  it('keeps a complete sibling-looking field inside result prose', () => {
    const resultText = 'Prose <status>failed</status> continues';
    const text = taskEnvelope(
      `<task-id>a</task-id><summary>Done</summary><result>${resultText}</result>`
    );
    expect(enrich(text).result).toEqual({
      kind: 'notification',
      title: 'Done',
      text: resultText,
    });
  });

  it.each([
    ['task-id', 'a<bad>'],
    ['tool-use-id', 't<bad>'],
    ['status', 'completed<bad>'],
    ['output-file', '/tmp/<bad>'],
  ])('rejects markup in scalar %s', (field, value) => {
    const fields = {
      'task-id': 'a',
      'tool-use-id': 't',
      'output-file': '/tmp/output',
      status: 'completed',
    };
    fields[field as keyof typeof fields] = value;
    const text = taskEnvelope(
      `<task-id>${fields['task-id']}</task-id><tool-use-id>${fields['tool-use-id']}</tool-use-id>` +
        `<output-file>${fields['output-file']}</output-file><status>${fields.status}</status>` +
        '<summary>Done</summary>'
    );
    const { message, result } = enrich(text);
    expect(result).toBe(message);
  });

  it('documents the accepted limitation when result prose quotes summary close before an opening tag', () => {
    // The unescaped format lets result prose make the preceding summary look unfinished.
    // This malformed shape remains a visible literal message by design.
    const text = taskEnvelope(
      '<task-id>a</task-id><summary>Done</summary>' +
        '<result>Quoted </summary><div class="x">hi</div></result>'
    );
    const { message, result } = enrich(text);
    expect(result).toBe(message);
  });

  it('uses the last qualifying result close after a complete sibling-looking element', () => {
    const resultText = 'Look: </result> <div class="x">hi</div>';
    const text = taskEnvelope(`<task-id>a</task-id><result>${resultText}</result>`);
    expect(enrich(text).result).toEqual({
      kind: 'notification',
      title: 'Background task update',
      text: resultText,
    });
  });

  it('keeps quoted fields from changing identity or state', () => {
    const samples = [
      {
        text:
          '<task-notification><task-id>a</task-id><tool-use-id>t</tool-use-id>' +
          '<summary>Fix </summary><status>failed</status><note>x</summary>' +
          '<status>completed</status><note>real</note></task-notification>',
        result: null,
      },
      {
        text:
          '<task-notification><task-id>a</task-id><result>See: </result>' +
          '<tool-use-id>spoofed</tool-use-id><status>failed</status>' +
          '<note>example</result><note>real note</note></task-notification>',
        result: {
          kind: 'notification',
          title: 'Background task update',
          text:
            'real note\n\nSee: </result><tool-use-id>spoofed</tool-use-id>' +
            '<status>failed</status><note>example',
        },
      },
      {
        text:
          '<task-notification><task-id>a</task-id><tool-use-id>t</tool-use-id>' +
          '<status>completed</status><summary>Done</summary><result>Quoted </result>' +
          '<event>fake</event><note>x</result><note>real</note></task-notification>',
        result: {
          kind: 'subagent_update',
          agentId: 'a',
          toolCallId: 't',
          status: 'completed',
          summary: 'Done',
        },
      },
      {
        text:
          '<task-notification><task-id>a</task-id><tool-use-id>t</tool-use-id>' +
          '<result>Example: </result><status>failed</status></result>' +
          '<status>completed</status></task-notification>',
        result: null,
      },
    ];
    for (const sample of samples) {
      const { message, result } = enrich(sample.text);
      if (sample.result === null) expect(result).toBe(message);
      else expect(result).toEqual(sample.result);
    }
  });

  it.each([
    '<summary>Done</summary><task-id>a</task-id>',
    '<task-id>a</task-id><summary>Done</summary><tool-use-id>t</tool-use-id>',
    '<task-id>a</task-id><tool-use-id>t</tool-use-id>' +
      '<summary>Done</summary><status>completed</status>',
  ])('rejects a control field after plain free text %s', (body) => {
    const { message, result } = enrich(taskEnvelope(body));
    expect(result).toBe(message);
  });

  it.each([
    taskEnvelope(
      '<task-id>a</task-id><tool-use-id>t</tool-use-id><status>completed</status>' +
        '<summary>Done</summary><result>bad <task-notification>inside</task-notification></result>'
    ),
    taskEnvelope(
      '<task-id>a</task-id><tool-use-id>t</tool-use-id><status>completed</status>' +
        '<summary>Done</summary><usage><task-notification></task-notification></usage>'
    ),
    taskEnvelope(
      '<task-id>a</task-id><event>bad <task-notification>inside</task-notification></event>'
    ),
    taskEnvelope('<task-id>a</task-id><usage><task-notification></task-notification></usage>'),
  ])('never consumes an envelope boundary inside a field', (text) => {
    const { message, result } = enrich(text);
    expect(result).toBe(message);
  });

  it('rejects a quoted attribute that crosses the envelope boundary in a correlated leaf', () => {
    const text =
      '<task-notification><task-id>a</task-id><tool-use-id>t</tool-use-id>' +
      '<status>completed</status><summary>First</summary><result><a title="foo\n' +
      '</task-notification>\nImportant user prose\n' +
      '<task-notification><task-id>b</task-id><summary>Second</summary>' +
      '<result>bar" >baz</result></task-notification>';
    const { message, result } = enrich(text);
    expect(result).toBe(message);
  });

  it('rejects a quoted attribute that crosses the envelope boundary in a passive leaf', () => {
    const text =
      '<task-notification><task-id>a</task-id><summary>First</summary><result><a title="foo\n' +
      '</task-notification>\nImportant user prose\n' +
      '<task-notification><task-id>b</task-id><summary>Second</summary>' +
      '<result>bar" >baz</result></task-notification>';
    const { message, result } = enrich(text);
    expect(result).toBe(message);
  });

  it('rejects a quoted attribute that crosses the envelope boundary inside usage', () => {
    const text =
      '<task-notification><task-id>a</task-id><tool-use-id>t</tool-use-id>' +
      '<status>completed</status><summary>First</summary><usage><a title="foo\n' +
      '</task-notification>\nImportant user prose\n' +
      '<task-notification><task-id>b</task-id><summary>Second</summary>" ></a>' +
      '</usage></task-notification>';
    const { message, result } = enrich(text);
    expect(result).toBe(message);
  });

  it('does not let an unclosed known field consume later envelopes', () => {
    const first =
      '<task-notification><task-id>a</task-id><status>completed</status>' +
      '<summary>First</summary><note>unfinished</task-notification>';
    const second = taskEnvelope('<task-id>b</task-id><note>Second</note>');
    const { message, result } = enrich(`${first}${second}`);
    expect(result).toBe(message);
  });

  it.each([
    '<usage/>',
    '<usage></usage>',
    '<usage>null</usage>',
    '<usage >null</usage>',
    '<usage kind="m" >null</usage>',
  ])('accepts usage form %s', (usage) => {
    const text = taskEnvelope(
      `<task-id>a</task-id><tool-use-id>t</tool-use-id><status>completed</status>` +
        `<summary>Done</summary>${usage}`
    );
    expect(enrich(text).result).toMatchObject({ kind: 'subagent_update', status: 'completed' });
  });

  it('keeps an empty status available for a passive notification', () => {
    const text = taskEnvelope('<task-id>a</task-id><status></status><event>Finished</event>');
    expect(enrich(text).result).toEqual({
      kind: 'notification',
      title: 'Background task update',
      text: 'Finished',
    });
  });

  it('fails closed on deeply nested structured fields without throwing', () => {
    const depth = 15_000;
    const nested = `${'<future>'.repeat(depth)}value${'</future>'.repeat(depth)}`;
    const text = taskEnvelope(`<task-id>a</task-id><event>Done</event>${nested}`);
    expect(() => parseTaskNotification(text)).not.toThrow();
    expect(parseTaskNotification(text)).toBeNull();
    expect(() => enrich(text)).not.toThrow();
  });

  it('parses a 2 MB result and pathological less-than input without throwing', () => {
    const resultText = 'x'.repeat(2 * 1024 * 1024);
    const large = taskEnvelope(`<task-id>a</task-id><result>${resultText}</result>`);
    const start = performance.now();
    const largeResult = enrich(large).result;
    const lessThan = taskEnvelope(`<task-id>a</task-id><result>${'<'.repeat(200_000)}</result>`);
    const lessThanResult = enrich(lessThan).result;
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(largeResult).toEqual({
      kind: 'notification',
      title: 'Background task update',
      text: resultText,
    });
    expect(lessThanResult).toEqual({
      kind: 'notification',
      title: 'Background task update',
      text: '<'.repeat(200_000),
    });
  });

  it('parses arbitrary result text without throwing or changing a successful value', () => {
    let state = 0x12345678;
    const next = () => {
      state = (state * 1_664_525 + 1_013_904_223) >>> 0;
      return state;
    };
    const alphabet = 'abc <>/"\'\n=&[]{}';
    for (let sample = 0; sample < 100; sample++) {
      let resultText = '';
      for (let index = 0; index < 80; index++) {
        resultText += alphabet[next() % alphabet.length];
      }
      const text = taskEnvelope(`<task-id>a</task-id><result>${resultText}</result>`);
      const { message, result } = enrich(text);
      expect(() => enrich(text)).not.toThrow();
      if (result.kind === 'notification') expect(result.text).toBe(resultText);
      else expect(result).toBe(message);
    }
  });

  it('fuzzes whole token-built envelopes without merging boundaries or throwing', () => {
    let state = 0x9e3779b9;
    const next = () => {
      state = (state * 1_664_525 + 1_013_904_223) >>> 0;
      return state;
    };
    const tokens = [
      '<task-notification>',
      '</task-notification>',
      '<task-id>',
      '</task-id>',
      '<tool-use-id>',
      '</tool-use-id>',
      '<status>',
      '</status>',
      '<summary>',
      '</summary>',
      '<result>',
      '</result>',
      '<usage>',
      '</usage>',
      '<a b="',
      '">',
      '/>',
      '<',
      '</',
      "'",
      '"',
      ' ',
      '\n',
      'plain',
      'word',
    ];
    const inputs = [
      taskEnvelope(
        '<task-id>a</task-id><tool-use-id>t</tool-use-id><status>completed</status>' +
          '<summary>Done</summary>'
      ),
      `${taskEnvelope('<task-id>a</task-id><event>First</event>')} ${taskEnvelope('<task-id>b</task-id><event>Second</event>')}`,
      `prefix ${taskEnvelope('<task-id>a</task-id><event>First</event>')}`,
    ];
    for (let sample = 0; sample < 300; sample++) {
      let text = inputs[sample % inputs.length] ?? '';
      if (sample >= inputs.length) {
        text = '';
        for (let index = 0; index < 24; index++) text += tokens[next() % tokens.length];
      }

      const firstOpening = '<task-notification>';
      const firstClose = '</task-notification>';
      const openingIndex = text.indexOf(firstOpening);
      const secondOpening =
        openingIndex >= 0 && text.indexOf(firstOpening, openingIndex + firstOpening.length) >= 0;
      const firstCloseIndex = text.indexOf(firstClose, openingIndex + firstOpening.length);
      const outsideFirst =
        openingIndex >= 0 &&
        (text.slice(0, openingIndex).trim().length > 0 ||
          (firstCloseIndex >= 0 &&
            text.slice(firstCloseIndex + firstClose.length).trim().length > 0));

      let parsed: ReturnType<typeof parseTaskNotification> = null;
      let enriched: ReturnType<typeof enrich> | null = null;
      let threw = false;
      try {
        parsed = parseTaskNotification(text);
        enriched = enrich(text);
      } catch {
        threw = true;
      }
      expect(threw).toBe(false);
      if (parsed !== null || (enriched !== null && enriched.result.kind !== 'message')) {
        expect(secondOpening || outsideFirst).toBe(false);
      }
    }
  });

  it('preserves control fields placed before arbitrary result tokens', () => {
    let state = 0x243f6a88;
    const next = () => {
      state = (state * 1_664_525 + 1_013_904_223) >>> 0;
      return state;
    };
    const tokens = [
      '<task-notification>',
      '</task-notification>',
      '<result>',
      '</result>',
      '<usage>',
      '</usage>',
      '<a b="',
      '">',
      '/>',
      '<',
      '</',
      "'",
      '"',
      ' ',
      '\n',
      'plain',
      'word',
    ];
    for (let sample = 0; sample < 200; sample++) {
      let resultText = '';
      for (let index = 0; index < 24; index++) resultText += tokens[next() % tokens.length];
      const text =
        '<task-notification><task-id>fixed-task</task-id>' +
        '<tool-use-id>fixed-tool</tool-use-id><status>completed</status>' +
        `<result>${resultText}</result></task-notification>`;
      let parsed: ReturnType<typeof parseTaskNotification> = null;
      let threw = false;
      try {
        parsed = parseTaskNotification(text);
        enrich(text);
      } catch {
        threw = true;
      }
      expect(threw).toBe(false);
      if (parsed) {
        expect(parsed.taskId).toBe('fixed-task');
        expect(parsed.toolUseId).toBe('fixed-tool');
        expect(parsed.status).toBe('completed');
      }
    }
  });

  it.each(['stopped', 'killed', 'cancelled', 'canceled'])(
    'maps terminal status %j to a failed subagent update',
    (status) => {
      const text =
        `<task-notification><task-id>shell</task-id><tool-use-id>tool</tool-use-id>` +
        `<status>${status}</status><summary>Background shell ended</summary>` +
        '<usage><total_tokens>15</total_tokens></usage></task-notification>';
      expect(enrich(text).result).toMatchObject({
        kind: 'subagent_update',
        agentId: 'shell',
        toolCallId: 'tool',
        status: 'failed',
      });
    }
  );

  it('keeps an unknown status as a passive notification', () => {
    const text =
      '<task-notification><task-id>shell</task-id><tool-use-id>tool</tool-use-id>' +
      '<status>future-status</status><summary>Background shell ended</summary>' +
      '<note>Check partial results.</note><output-file>/tmp/output</output-file></task-notification>';
    expect(enrich(text).result).toEqual({
      kind: 'notification',
      title: 'Background shell ended',
      text: 'Status: future-status\n\nCheck partial results.\n\nOutput: /tmp/output',
    });
  });

  it('does not render usage XML in a passive notification', () => {
    const text = monitor.replace(
      '</event>',
      '</event><usage><total_tokens>15</total_tokens><tool_uses>2</tool_uses></usage>'
    );
    expect(enrich(text).result).toEqual({
      kind: 'notification',
      title: 'Monitor event: "main benchmark step results"',
      text: '[Monitor expired after 30m with 12 events delivered. Re-arm it if you still need the watch.]',
    });
  });

  it('accepts unknown well-formed fields for a correlated subagent update', () => {
    const text =
      '<task-notification><task-id>a</task-id><future>Keep me</future>' +
      '<tool-use-id>t</tool-use-id><status>completed</status><summary>Agent update</summary>' +
      '</task-notification>';
    expect(enrich(text).result).toEqual({
      kind: 'subagent_update',
      agentId: 'a',
      toolCallId: 't',
      status: 'completed',
      summary: 'Agent update',
    });
  });

  it('parses reordered multiline attributes and nested same-name usage elements', () => {
    const text = `<task-notification>
      <usage kind="metrics">
        <usage><total_tokens>15</total_tokens></usage>
        <tool_uses>2</tool_uses>
      </usage>
      <task-id>a</task-id>
      <tool-use-id>t</tool-use-id>
      <status>completed</status>
      <summary>Agent update</summary>
    </task-notification>`;
    expect(enrich(text).result).toEqual({
      kind: 'subagent_update',
      agentId: 'a',
      toolCallId: 't',
      status: 'completed',
      summary: 'Agent update',
    });
  });

  it('treats monitor events as notifications even with tool correlation metadata', () => {
    const text = monitor.replace(
      '<task-id>',
      '<tool-use-id>tool</tool-use-id><status>completed</status><task-id>'
    );
    expect(enrich(text).result.kind).toBe('notification');
  });

  it('preserves multiline event content as literal text', () => {
    const text = monitor.replace(
      /<event>[\s\S]*?<\/event>/,
      '<event>first\n<script>danger()</script>\n**literal** & text\n<command-name>/model</command-name></event>'
    );
    expect(enrich(text).result).toMatchObject({
      kind: 'notification',
      text: 'first\n<script>danger()</script>\n**literal** & text\n<command-name>/model</command-name>',
    });
  });

  it('accepts surrounding whitespace and CRLF envelopes', () => {
    expect(enrich(` \r\n${monitor.replaceAll('\n', '\r\n')}\r\n `).result).toEqual(
      enrich(monitor).result
    );
  });

  it('supplies a title when only event content is present', () => {
    expect(
      enrich('<task-notification><task-id>a</task-id><event>Finished</event></task-notification>')
        .result
    ).toEqual({ kind: 'notification', title: 'Background task update', text: 'Finished' });
  });

  it.each([
    ['prefix prose', `Please explain ${monitor}`],
    ['suffix prose', `${monitor}\nAnd run this next`],
    ['code fence', `\`\`\`xml\n${monitor}\n\`\`\``],
    [
      'unknown field',
      monitor.replace('</task-notification>', '<future>Keep me</future></task-notification>'),
    ],
    [
      'duplicate field',
      monitor.replace('</task-notification>', '<event>Keep both</event></task-notification>'),
    ],
    ['missing task ID', monitor.replace('<task-id>monitor-1</task-id>', '')],
    ['empty task ID', monitor.replace('monitor-1', ' ')],
    ['missing content', '<task-notification><task-id>a</task-id></task-notification>'],
    ['unclosed field', monitor.replace('</event>', '')],
    ['multiple envelopes', `${monitor}\n${monitor}`],
  ])('leaves %s untouched rather than losing content', (_label, text) => {
    const { message, result } = enrich(text);
    expect(result).toBe(message);
  });

  it.each([
    { role: 'assistant' as const },
    { promptId: 'accepted-user-prompt' },
    { attachments: [{ id: 'image', name: 'photo.png', mimeType: 'image/png' as const }] },
  ])('keeps explicit conversational content intact (%j)', (extra) => {
    const { message, result } = enrich(monitor, extra);
    expect(result).toBe(message);
  });

  it('preserves all content when the provider splits the envelope at any boundary', () => {
    for (let split = 1; split < monitor.length; split++) {
      const parser = new AcpTranscriptParser({
        conversationId: 'split',
        enrich: enrichClaudeUpdate,
      });
      parser.push(raw(monitor.slice(0, split)), 0);
      parser.push(raw(monitor.slice(split)), 1);
      parser.endTurn(2);
      expect(
        parser.history
          .flatMap((turn) => turn.items)
          .map((item) => ('text' in item ? item.text : ''))
          .join('')
      ).toBe(monitor);
    }
  });

  it.each(['completed', 'stopped'] as const)(
    'settles a background agent with %s status across live and replay paths',
    (status) => {
      const launch: SessionUpdate = {
        sessionUpdate: 'tool_call',
        toolCallId: 'review-tool',
        title: 'Review',
        _meta: {
          claudeCode: {
            toolName: 'Agent',
            toolResponse: { isAsync: true, status: 'async_launched', agentId: 'review' },
          },
        },
      };
      const completion = raw(
        '<task-notification><task-id>review</task-id><tool-use-id>review-tool</tool-use-id>' +
          `<status>${status}</status><summary>Review ${status}</summary><result>Partial</result>` +
          '<usage><subagent_tokens>15</subagent_tokens><tool_uses>2</tool_uses>' +
          '<duration_ms>120</duration_ms></usage></task-notification>'
      );
      const deps = { conversationId: 'background', enrich: enrichClaudeUpdate };
      const background = new AcpTranscriptParser(deps);
      background.push(launch, 0);
      background.endTurn(1);
      background.push(completion, 3);
      expect(background.agents[0]?.status).toBe(status === 'completed' ? 'completed' : 'failed');
      expect(background.activeTurn).toBeNull();
      expect(background.history.flatMap((turn) => turn.items)).toEqual([
        expect.objectContaining({
          kind: 'spawn-subagent-tool-call',
          status: status === 'completed' ? 'done' : 'error',
        }),
      ]);
      expect(
        background.history.flatMap((turn) => turn.items).some((item) => item.kind === 'message')
      ).toBe(false);
      const replay = AcpTranscriptParser.replay([launch, completion], deps);
      expect(replay.agents[0]?.status).toBe(status === 'completed' ? 'completed' : 'failed');
    }
  );

  it('produces the same typed notice on live and replay paths', () => {
    const updates: SessionUpdate[] = [
      raw('Compare main'),
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Results' } },
      raw(monitor),
    ];
    const deps = { conversationId: 'parity', enrich: enrichClaudeUpdate };
    const live = new AcpTranscriptParser(deps);
    updates.forEach((update, i) => live.push(update, i));
    live.endTurn(5);
    const replay = AcpTranscriptParser.replay(updates, deps);
    expect(live.history[0]).toMatchObject({ startedAt: 0, durationMs: 5 });
    expect(replay.committed).toEqual(
      live.history.map((turn) => ({ ...turn, startedAt: undefined, durationMs: undefined }))
    );
    expect(replay.active).toBeNull();
    expect(replay.agents).toEqual([]);
  });
});
