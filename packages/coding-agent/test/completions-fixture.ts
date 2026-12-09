export function completionsFixture(
  text: string,
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_cache_hit_tokens?: number },
): Response {
  const chunk = { id: 'fixture-answer', object: 'chat.completion.chunk', model: 'deepseek-flash', created: 1 }
  return new Response([
    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ ...chunk, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage })}\n\n`,
    'data: [DONE]\n\n',
  ].join(''), { headers: { 'content-type': 'text/event-stream' } })
}
