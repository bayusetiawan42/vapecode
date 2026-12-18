type Json = Record<string, any>

export type Usage = {
  input?: number
  output?: number
  cacheRead?: number
  cacheWrite?: number
}

// Merge protocol-reported usage without letting absent/undefined fields erase
// values that were already known from earlier chunks.
export function mergeUsage(existing: Usage, incoming: Usage): Usage {
  const merged: Usage = {}
  if (typeof incoming.input === 'number') merged.input = incoming.input
  else if (typeof existing.input === 'number') merged.input = existing.input
  if (typeof incoming.output === 'number') merged.output = incoming.output
  else if (typeof existing.output === 'number') merged.output = existing.output
  if (typeof incoming.cacheRead === 'number') merged.cacheRead = incoming.cacheRead
  else if (typeof existing.cacheRead === 'number') merged.cacheRead = existing.cacheRead
  if (typeof incoming.cacheWrite === 'number') merged.cacheWrite = incoming.cacheWrite
  else if (typeof existing.cacheWrite === 'number') merged.cacheWrite = existing.cacheWrite
  return merged
}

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
