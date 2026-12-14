import { customElement, WebComponent } from 'solid-ui'
import { html } from 'lit'
import { property } from 'lit/decorators.js'
import type { LayoutMode } from 'pane-registry'
import styles from './FolderPaneContent.styles.css'

@customElement('folder-pane-content')
export default class FolderPaneContent extends WebComponent {
  static styles = styles

  @property({ reflect: true })
  accessor layout: LayoutMode = 'desktop'

  render () {
    return html`
      <slot></slot>
    `
  }
}
