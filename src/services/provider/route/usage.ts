type Json = Record<string, any>

export function makeAnthropicUsage(input?: {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}): Json {
  return {
    input_tokens: input?.input ?? 0,
    output_tokens: input?.output ?? 0,
    cache_creation_input_tokens: input?.cacheWrite ?? 0,
    cache_read_input_tokens: input?.cacheRead ?? 0,
    cache_creation: {
      ephemeral_1h_input_tokens: 0,
      ephemeral_5m_input_tokens: 0,
    },
  }
}
