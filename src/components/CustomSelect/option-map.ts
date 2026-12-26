import type { ReactNode } from 'react'
import type { OptionWithDescription } from './select.js'

type OptionMapItem<T> = {
  label: ReactNode
  value: T
  description?: string
  disabled?: boolean
  dimmed?: boolean
  previous: OptionMapItem<T> | undefined
  next: OptionMapItem<T> | undefined
  index: number
}

export default class OptionMap<T> extends Map<T, OptionMapItem<T>> {
  readonly first: OptionMapItem<T> | undefined
  readonly last: OptionMapItem<T> | undefined

  constructor(options: OptionWithDescription<T>[]) {
    const items: Array<[T, OptionMapItem<T>]> = []
    let firstItem: OptionMapItem<T> | undefined
    let lastItem: OptionMapItem<T> | undefined
    let previous: OptionMapItem<T> | undefined
    let index = 0

    for (const option of options) {
      const item = {
        label: option.label,
        value: option.value,
        description: option.description,
        disabled: option.disabled === true,
        // Dimmed rows stay in the navigation chain; only `disabled` skips.
        dimmed: option.dimmed === true,
        previous,
        next: undefined,
        index,
      }

      // Keyboard navigation skips disabled rows (e.g. provider headers).
      if (!item.disabled) {
        if (previous) {
          previous.next = item
        }
        firstItem ||= item
        lastItem = item
        previous = item
      }

      items.push([option.value, item])
      index++
    }

    super(items)
    this.first = firstItem
    this.last = lastItem
  }
}
