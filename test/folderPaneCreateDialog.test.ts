// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from 'vitest'
import FolderPaneCreateDialog from '../src/components/folder-pane-storage-header/FolderPaneCreateDialog'
import { invalidCreationNameMessage } from '../src/creationSafety'

afterEach(() => {
  document.body.replaceChildren()
  vi.restoreAllMocks()
})

describe('folder-pane creation dialog accessibility', () => {
  it('names the native dialog with its visible heading', async () => {
    const dialog = new FolderPaneCreateDialog()
    dialog.label = 'Pad'
    document.body.append(dialog)

    await dialog.updateComplete
    const sharedDialog = dialog.renderRoot.querySelector('solid-ui-dialog') as HTMLElement & {
      updateComplete: Promise<unknown>
      shadowRoot: ShadowRoot
    }
    await sharedDialog.updateComplete

    expect(sharedDialog.shadowRoot.querySelector('dialog')?.getAttribute('aria-label'))
      .toBe('New Pad')
  })

  it.each(['..', 'folder/name'])('keeps invalid name "%s" and associates correction guidance with the input', async name => {
    const dialog = new FolderPaneCreateDialog()
    const close = vi.fn()
    dialog['close'] = close
    document.body.append(dialog)
    await dialog.updateComplete
    const input = dialog.renderRoot.querySelector<HTMLInputElement>('input')!
    input.value = name
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true
    }))
    await dialog.updateComplete

    expect(close).not.toHaveBeenCalled()
    expect(input.value).toBe(name)
    expect(input.getAttribute('aria-invalid')).toBe('true')
    const errorId = input.getAttribute('aria-describedby')!
    expect(dialog.renderRoot.querySelector(`#${errorId}`)?.textContent).toBe(invalidCreationNameMessage)
    expect(input.closest('label')?.textContent).not.toContain(invalidCreationNameMessage)
    expect(dialog.shadowRoot?.activeElement).toBe(input)

    input.value = 'valid name'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await dialog.updateComplete
    expect(input.hasAttribute('aria-invalid')).toBe(false)
    expect(input.hasAttribute('aria-describedby')).toBe(false)
    expect(dialog.renderRoot.querySelector('[role="alert"]')).toBeNull()
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    expect(close).toHaveBeenCalledExactlyOnceWith('valid name')
  })

  it('returns false once for Escape and a subsequent native close', async () => {
    const dialog = new FolderPaneCreateDialog()
    const close = vi.fn()
    dialog['close'] = close
    document.body.append(dialog)
    await dialog.updateComplete
    const wrapper = dialog.shadowRoot!.querySelector('solid-ui-dialog') as HTMLElement & { updateComplete: Promise<boolean> }
    await wrapper.updateComplete
    const nativeDialog = wrapper.shadowRoot!.querySelector('dialog')!
    const cancel = new Event('cancel', { cancelable: true })
    nativeDialog.dispatchEvent(cancel)
    nativeDialog.dispatchEvent(new Event('close'))
    dialog.remove()

    expect(cancel.defaultPrevented).toBe(true)
    expect(close).toHaveBeenCalledExactlyOnceWith(false)
  })

  it('returns false and restores focus when removed externally', async () => {
    const trigger = document.createElement('button')
    document.body.append(trigger)
    trigger.focus()
    const dialog = new FolderPaneCreateDialog()
    const close = vi.fn()
    dialog['close'] = close
    document.body.append(dialog)
    await dialog.updateComplete
    const input = dialog.renderRoot.querySelector<HTMLInputElement>('input')!
    input.focus()
    dialog.remove()
    await Promise.resolve()

    expect(close).toHaveBeenCalledExactlyOnceWith(false)
    expect(document.activeElement).toBe(trigger)
  })

  it('wraps keyboard focus between the dialog actions', async () => {
    const dialog = new FolderPaneCreateDialog()
    document.body.append(dialog)
    await dialog.updateComplete
    const input = dialog.renderRoot.querySelector<HTMLInputElement>('input')!
    input.value = 'valid name'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await dialog.updateComplete

    const actions = Array.from(dialog.shadowRoot!.querySelectorAll('solid-ui-button'))
      .filter(action => !action.shadowRoot!.querySelector('button')!.disabled)
    const first = actions[0].shadowRoot!.querySelector('button')!
    const last = actions.at(-1)!.shadowRoot!.querySelector('button')!

    last.focus()
    last.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab', bubbles: true, composed: true, cancelable: true
    }))
    expect(actions[0].shadowRoot!.activeElement).toBe(first)

    first.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Tab', shiftKey: true, bubbles: true, composed: true, cancelable: true
    }))
    expect(actions.at(-1)!.shadowRoot!.activeElement).toBe(last)
  })
})
