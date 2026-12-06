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
})
