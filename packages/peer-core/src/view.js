import b4a from 'b4a'

export const K = {
  workspace: () => 'ws',
  channel: id => `channel!${id}`,
  channelPrefix: () => 'channel!',
  memberByIdentity: hex => `member!id!${hex}`,
  memberByWriter: hex => `member!w!${hex}`,
  memberPrefix: () => 'member!id!',
  seen: hex => `seen!${hex}`,
  bindingNonce: hex => `bnonce!${hex}`,
  message: (channelId, seq) => `msg!${channelId}!${String(seq).padStart(12, '0')}`,
  messagePrefix: channelId => `msg!${channelId}!`,
  messageById: hex => `msgid!${hex}`,
  meta: () => 'meta!msg'
}

export const hex = buf => b4a.toString(buf, 'hex')
export const unhex = str => b4a.from(str, 'hex')

export async function getValue (view, key) {
  const node = await view.get(key)
  return node ? node.value : null
}

export async function listRange (view, prefix, { limit = 1000, reverse = false } = {}) {
  const out = []
  for await (const node of view.createReadStream({ gte: prefix, lt: prefix + '\xff', limit, reverse })) {
    out.push(node.value)
  }
  return out
}
