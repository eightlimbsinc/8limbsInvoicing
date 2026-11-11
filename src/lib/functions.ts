import { supabase } from './supabase'

/** Calls a Supabase Edge Function, surfacing its own error message. */
export async function callFunction<T = { ok: true }>(name: string, body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke(name, { body })
  if (error) {
    const detail = await (error as { context?: Response }).context?.json?.().catch(() => null)
    if (detail?.error) throw new Error(detail.error)
    if (/Failed to send|FunctionsFetchError|not found/i.test(String(error.message)))
      throw new Error(`The ${name} function isn’t set up in Supabase yet — see the README.`)
    throw error
  }
  return data as T
}
