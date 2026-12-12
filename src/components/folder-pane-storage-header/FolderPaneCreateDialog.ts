import { DialogComponent, customElement } from 'solid-ui'
import { html, nothing } from 'lit'
import { property, query, state } from 'lit/decorators.js'
import { getCreationDialogText } from '../../helpers'
import { invalidCreationNameMessage, isSafeCreationName } from '../../creationSafety'
import styles from './FolderPaneCreateDialog.styles.css'

import 'solid-ui/components/button'
import 'solid-ui/components/dialog'
import 'solid-ui/components/dialog-content'
import 'solid-ui/components/dialog-footer'
import 'solid-ui/components/dialog-header'
import '~icons/lucide/x'

@customElement('folder-pane-create-dialog')
export default class FolderPaneCreateDialog extends DialogComponent<string | false> {
  static styles = styles

  @property({ attribute: false })
  accessor label: string | null = null

  @state()
  accessor name = ''

  @state()
  accessor validationMessage = ''

  @query('input')
  private accessor nameInput: HTMLInputElement | null = null

  private closing = false
  private restoreFocus = false
  private readonly opener: HTMLElement | null

  constructor () {
    super()
    this.addEventListener('focusin', this.handleFocusIn)
    let activeElement = this.ownerDocument.activeElement
    while (activeElement?.shadowRoot?.activeElement) {
      activeElement = activeElement.shadowRoot.activeElement
    }
    this.opener = activeElement instanceof HTMLElement && activeElement !== this.ownerDocument.body ? activeElement : null
  }

  private handleFocusIn = (event: FocusEvent) => {
    if (event.composedPath().includes(this)) this.restoreFocus = true
  }

  private closeDialog (result: string | false) {
    if (this.closing) return
    this.markFocusForRestoration()
    this.closing = true
    this.close(result)
    const dialog = this.shadowRoot?.querySelector('solid-ui-dialog')?.shadowRoot?.querySelector('dialog')
    if (dialog?.open && typeof dialog.close === 'function') dialog.close()
  }

  private markFocusForRestoration () {
    let activeElement = this.ownerDocument.activeElement
    let focusInsideDialog = this.shadowRoot?.contains(activeElement) === true
    while (activeElement?.shadowRoot?.activeElement) {
      activeElement = activeElement.shadowRoot.activeElement
      focusInsideDialog ||= this.shadowRoot?.contains(activeElement) === true
    }
    this.restoreFocus ||= focusInsideDialog
  }

  private cancel = () => this.closeDialog(false)

  private confirm = () => {
    const name = this.name.trim()

    if (!isSafeCreationName(name)) {
      this.validationMessage = invalidCreationNameMessage
      this.nameInput?.focus()
      return
    }

    this.closeDialog(name)
  }

  private onNameInput = (event: Event) => {
    this.name = (event.target as HTMLInputElement).value
    this.validationMessage = ''
  }

  private onNameKeydown = (event: KeyboardEvent) => {
    if (event.key === 'Enter') {
      event.preventDefault()
      this.confirm()
    }
  }

  private handleKeyDown = (event: KeyboardEvent) => {
    if (event.key !== 'Tab') return

    const buttons = Array.from(this.shadowRoot?.querySelectorAll('solid-ui-button') ?? [])
      .map(component => component.shadowRoot?.querySelector('button'))
      .filter((button): button is HTMLButtonElement => !!button && !button.disabled)

    if (buttons.length === 0) return

    const focusedIndex = buttons.findIndex(button => {
      const shadowRoot = button.getRootNode()
      return shadowRoot instanceof ShadowRoot && shadowRoot.activeElement === button
    })

    if (event.shiftKey && focusedIndex === 0) {
      event.preventDefault()
      buttons[buttons.length - 1]?.focus()
    } else if (!event.shiftKey && focusedIndex === buttons.length - 1) {
      event.preventDefault()
      buttons[0]?.focus()
    }
  }

  protected async firstUpdated () {
    super.firstUpdated()
    const dialog = this.shadowRoot?.querySelector<HTMLElement & { updateComplete: Promise<boolean> }>('solid-ui-dialog')
    await dialog?.updateComplete
    const nativeDialog = dialog?.shadowRoot?.querySelector('dialog')
    if (!nativeDialog) throw new Error('Folder pane create dialog did not render a native dialog')
    nativeDialog.addEventListener('cancel', event => {
      event.preventDefault()
      this.closeDialog(false)
    })
    nativeDialog.addEventListener('close', event => {
      event.stopImmediatePropagation()
      if (this.isConnected) this.closeDialog(false)
    }, { capture: true })
    requestAnimationFrame(() => {
      this.restoreFocus = true
      this.nameInput?.focus()
      this.nameInput?.setSelectionRange(0, this.nameInput.value.length)
    })
  }

  disconnectedCallback () {
    if (!this.closing) {
      this.markFocusForRestoration()
      this.closeDialog(false)
    }
    super.disconnectedCallback()
    queueMicrotask(() => {
      const doc = this.ownerDocument
      if (this.isConnected || !this.restoreFocus || (doc.activeElement && doc.activeElement !== doc.body)) return
      if (this.opener?.isConnected) {
        this.opener.focus()
      }
      if (!doc.activeElement || doc.activeElement === doc.body) {
        const main = doc.querySelector('main')
        if (main) {
          const previousTabIndex = main.getAttribute('tabindex')
          main.tabIndex = -1
          main.focus()
          if (previousTabIndex === null) main.removeAttribute('tabindex')
          else main.setAttribute('tabindex', previousTabIndex)
        }
      }
    })
    this.removeEventListener('focusin', this.handleFocusIn)
  }

  protected render () {
    const paneLabel = this.label ?? 'Container'
    const { title, placeholder } = getCreationDialogText(paneLabel)
    const displayLabel = title.slice(4)
    const fieldLabel = `${displayLabel} name`

    return html`
      <solid-ui-dialog title=${title} @keydown=${this.handleKeyDown}>
        <solid-ui-dialog-header slot="header" class="folder-pane-create-dialog-header">
          <h1>${title}</h1>
          <solid-ui-button variant="ghost" @click=${this.cancel} title="Close" aria-label="Close">
            <icon-lucide-x slot="icon"></icon-lucide-x>
          </solid-ui-button>
        </solid-ui-dialog-header>
        <solid-ui-dialog-content>
          <label class="folder-pane-create-dialog-label">
            <span>${fieldLabel}</span>
            <input
              type="text"
              placeholder=${placeholder}
              aria-invalid=${this.validationMessage ? 'true' : nothing}
              aria-describedby=${this.validationMessage ? 'creation-name-error' : nothing}
              .value=${this.name}
              @input=${this.onNameInput}
              @keydown=${this.onNameKeydown}
            />
          </label>
          ${this.validationMessage
            ? html`<span id="creation-name-error" class="folder-pane-create-dialog-error" role="alert">${this.validationMessage}</span>`
            : nothing}
        </solid-ui-dialog-content>
        <solid-ui-dialog-footer>
          <solid-ui-button variant="secondary" @click=${this.cancel}>
            Cancel
          </solid-ui-button>
          <solid-ui-button ?disabled=${!this.name.trim()} @click=${this.confirm}>
            Create
          </solid-ui-button>
        </solid-ui-dialog-footer>
      </solid-ui-dialog>
    `
  }
}
