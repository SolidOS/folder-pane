import { aclControl, composeExplorer, customElement, FILE_EXPLORER_BACK_EVENT, FILE_EXPLORER_OPEN_PANE_EVENT, getPreferredPane, getRelevantPanes, isExplorerEvent, log, ns, preparePaneMenuItems, showDialog, WebComponent } from 'solid-ui'
import { authn, authSession } from 'solid-logic'
import { resourceAccessCache } from '../../accessCache'
import { html, nothing } from 'lit'
import { property, query, state } from 'lit/decorators.js'
import type { PropertyValues } from 'lit'
import type { DataBrowserContext, LayoutMode, PaneDefinition } from 'pane-registry'
import '../folder-pane-container'
import '../folder-pane-sidebar'
import '../folder-pane-content'
import '../folder-pane-storage-header'
import type { NamedNode } from 'rdflib'
import 'solid-ui/components/file-explorer-provider'
import 'solid-ui/components/button'
import type FileExplorerProvider from 'solid-ui/components/file-explorer-provider'
import 'solid-ui/components/error-state'
import 'solid-ui/components/file-explorer-header'
import type FolderPaneContainer from '../folder-pane-container/FolderPaneContainer'
import '~icons/lucide/chevron-left'
import { getApplicationContainerForSubject, getApplicationSubjectForContainer, getIndexedContainer, isAccessDeniedError, isContainerResource, isJavaScriptFile, type FolderPaneResourceLogic } from '../../helpers'
import { invalidateRenderRequest, isCurrentRenderRequest, type RenderRequest } from './renderRequest'
import FolderPaneCreateDialog from '../folder-pane-storage-header/FolderPaneCreateDialog'
import { getPaneLabel } from '../../helpers'
import { isSafeCreationName, invalidCreationNameMessage } from '../../creationSafety'
import { mintPaneInstance, PaneMintError, setMintStatus } from '../../mintPaneInstance'
import * as debug from '../../debug'
import { clearFailedResource } from './resourceLoad'

type DocumentStatement = {
  subject: { toNT?: () => string, value?: string }
  predicate: { toNT?: () => string, value?: string }
  object: { toNT?: () => string, value?: string }
  graph: { toNT?: () => string, value?: string }
}

const termSignature = (term: DocumentStatement['subject']) =>
  typeof term.toNT === 'function' ? term.toNT() : term.value ?? ''

const documentSnapshotSignature = (statements: DocumentStatement[]) =>
  statements
    .map(statement => [
      termSignature(statement.subject),
      termSignature(statement.predicate),
      termSignature(statement.object),
      termSignature(statement.graph)
    ].join('|'))
    .sort()
    .join('\n')

type CreatedResource = {
  container: NamedNode
  containedResource: NamedNode
  /** Omit to refresh listings without changing the content view (multi-file uploads). */
  newInstance?: NamedNode
  pane?: PaneDefinition
}

type ExplorerRenderOptions = {
  paneOptions?: unknown
  isCurrent?: () => boolean
  showHeader?: boolean
}

type ContentError = {
  title: string
  message: string
  retry?: () => void
}

type DownstreamChangeDetail = {
  store: object
  subject: NamedNode
}

type DownstreamRegistration = {
  container: NamedNode
  views: Set<FolderPaneView>
}

const downstreamRegistrations = new WeakMap<object, Map<string, DownstreamRegistration>>()
let contentStatusSequence = 0

export const DEFAULT_SIDEBAR_WIDTH = 256
export const MIN_SIDEBAR_WIDTH = 180
export const MAX_SIDEBAR_WIDTH = 480
export const MIN_CONTENT_WIDTH = 320
export const SIDEBAR_RESIZE_STEP = 16
export const NARROW_PANE_BREAKPOINT = 768

export function clampSidebarWidth (requestedWidth: number, availableWidth: number): number {
  if (!Number.isFinite(availableWidth) || availableWidth <= MIN_CONTENT_WIDTH) {
    return DEFAULT_SIDEBAR_WIDTH
  }
  const availableSidebarWidth = availableWidth - MIN_CONTENT_WIDTH
  if (availableSidebarWidth < MIN_SIDEBAR_WIDTH) {
    return DEFAULT_SIDEBAR_WIDTH
  }
  const requested = Number.isFinite(requestedWidth) ? requestedWidth : DEFAULT_SIDEBAR_WIDTH
  return Math.min(MAX_SIDEBAR_WIDTH, availableSidebarWidth, Math.max(MIN_SIDEBAR_WIDTH, requested))
}

@customElement('folder-pane-view')
export default class FolderPaneView extends WebComponent {
  @property({ attribute: false })
  accessor browserContext: DataBrowserContext | undefined = undefined

  private get store () {
    return this.browserContext?.session.store
  }

  @property({ attribute: false })
  accessor subject: NamedNode | undefined = undefined

  private get resourceLogic (): FolderPaneResourceLogic | undefined {
    return this.browserContext?.session.logic.resource as FolderPaneResourceLogic | undefined
  }

  private get displayedResource (): NamedNode | undefined {
    return this.selectedResource ?? this.subject
  }

  @property({ type: Boolean, attribute: 'full-view' })
  accessor fullView = false

  @property({ reflect: true })
  accessor layout: LayoutMode = 'desktop'

  @state()
  accessor selectedResource: NamedNode | undefined = undefined

  @state()
  private accessor standaloneBreadcrumbRoot: NamedNode | undefined = undefined

  @state()
  accessor containerView: 'grid' | 'list' = 'grid'

  @state()
  accessor searchQuery = ''

  @state()
  private accessor sidebarCollapsed = false

  @state()
  private accessor sidebarWidth = DEFAULT_SIDEBAR_WIDTH

  @state()
  private accessor sidebarMaximumWidth = MAX_SIDEBAR_WIDTH

  @state()
  private accessor contentError: ContentError | undefined = undefined

  @state()
  private accessor showingContainer = false

  @state()
  private accessor contentBusy = false

  @state()
  private accessor contentAnnouncement = ''

  private contentErrorFocusTarget: HTMLElement | null = null
  private readonly contentStatusId = `folder-pane-content-status-${++contentStatusSequence}`
  private readonly fullViewStatusId = `folder-pane-full-view-status-${contentStatusSequence}`
  private readonly sidebarId = `folder-pane-sidebar-${contentStatusSequence}`

  @state()
  private accessor activePaneName: string | undefined = undefined

  @state()
  private accessor canCreate = false

  private initialLoadGeneration = 0
  private renderGeneration = 0
  private downstreamSubscriptions = new Set<DownstreamRegistration>()
  private permissionGeneration = 0
  private permissionRequest: { containerUri: string, resourceLogic: unknown } | undefined
  private creationInFlight = false
  private authListenersAttached = false
  private dropProtectionAttached = false
  private sidebarResizeObserver: ResizeObserver | undefined
  private responsiveLayoutInitialized = false
  private sidebarDrag: {
    separator: HTMLElement
    pointerId: number
    startX: number
    startWidth: number
  } | undefined

  @query('folder-pane-content')
  private accessor contentView: HTMLElement | null = null

  @query('.folder-pane-full-view')
  private accessor fullViewTarget: HTMLElement | null = null

  @query('folder-pane-sidebar')
  private accessor sidebar: (HTMLElement & { refreshResources?: (container?: NamedNode) => void }) | null = null

  /** Below-content area for pane creation progress, errors and setup UI. */
  @query('.folder-pane-status')
  accessor statusArea: HTMLElement | null = null

  protected createRenderRoot () {
    return this
  }

  connectedCallback () {
    super.connectedCallback()
    const shell = this.querySelector('.folder-pane-main-content')
    if (shell) this.sidebarResizeObserver?.observe(shell)
    if (!this.dropProtectionAttached) {
      aclControl.preventBrowserDropEvents(this.ownerDocument)
      this.dropProtectionAttached = true
    }
    this.addEventListener('folder-pane-create-pane', this.handleCreatePane)
    this.addEventListener('folder-pane-upload', this.handleUpload)
    this.addEventListener('folder-pane-upload-files', this.handleDroppedFiles)
    this.addEventListener('folder-pane-upload-rejected', this.handleUploadRejected)
    this.addEventListener('resource-open-pane', this.handleResourceOpenPane as EventListener)
    this.ownerDocument.addEventListener('solid-resource-deleted', this.handleResourceDeleted)
    if (!this.authListenersAttached) {
      authSession.events.on('login', this.handleAuthChange)
      authSession.events.on('logout', this.handleAuthChange)
      this.authListenersAttached = true
    }
    if (this.subject) this.subscribeToContainerChanges()
    const activeContainer = this.getActiveContainer()
    if (activeContainer) this.subscribeToContainerChanges(activeContainer)
  }

  disconnectedCallback () {
    this.finishSidebarResize()
    this.sidebarResizeObserver?.disconnect()
    // Invalidate awaited renders before detaching listeners. A late response
    // must never replace content in a detached view.
    this.renderGeneration = invalidateRenderRequest(this.renderGeneration)
    this.initialLoadGeneration++
    this.removeEventListener('folder-pane-create-pane', this.handleCreatePane)
    this.removeEventListener('folder-pane-upload', this.handleUpload)
    this.removeEventListener('folder-pane-upload-files', this.handleDroppedFiles)
    this.removeEventListener('folder-pane-upload-rejected', this.handleUploadRejected)
    this.removeEventListener('resource-open-pane', this.handleResourceOpenPane as EventListener)
    this.ownerDocument.removeEventListener('solid-resource-deleted', this.handleResourceDeleted)
    for (const subscription of this.downstreamSubscriptions) {
      subscription.views.delete(this)
    }
    this.downstreamSubscriptions.clear()
    if (this.authListenersAttached) {
      authSession.events.off('login', this.handleAuthChange)
      authSession.events.off('logout', this.handleAuthChange)
      this.authListenersAttached = false
    }
    super.disconnectedCallback()
  }

  protected firstUpdated () {
    this.updateSidebarBounds()
    if (typeof ResizeObserver !== 'undefined') {
      this.sidebarResizeObserver = new ResizeObserver(entries => {
        this.updateSidebarBounds()
        const width = entries[0]?.contentRect.width ?? 0
        if (this.responsiveLayoutInitialized || width <= 0) return
        this.responsiveLayoutInitialized = true
        if (width < NARROW_PANE_BREAKPOINT) {
          void this.handleSidebarToggle(new Event('folder-pane-responsive-collapse'))
        }
      })
      const shell = this.querySelector('.folder-pane-main-content')
      if (shell) this.sidebarResizeObserver.observe(shell)
      this.sidebarResizeObserver.observe(this)
    }
  }

  protected willUpdate (changedProperties: PropertyValues<this>) {
    if (changedProperties.has('subject') || changedProperties.has('browserContext')) {
      if (this.subject) {
        this.standaloneBreadcrumbRoot = this.fullView
          ? this.getStandaloneBreadcrumbRoot(this.subject)
          : this.subject
      }
      this.selectedResource = undefined
      this.renderGeneration++
      this.initialLoadGeneration++
      this.refreshCreationPermission()
    } else if (changedProperties.has('selectedResource')) {
      this.refreshCreationPermission()
    }

    if (changedProperties.has('fullView') && changedProperties.get('fullView') !== undefined) {
      if (this.subject) {
        this.standaloneBreadcrumbRoot = this.fullView
          ? this.getStandaloneBreadcrumbRoot(this.subject)
          : this.subject
      }
      if (!this.selectedResource) {
        this.showingContainer = true
        this.contentError = undefined
      }
    }
  }

  private handleAuthChange = () => {
    resourceAccessCache.clear()
    this.refreshCreationPermission(true)
    this.requestUpdate()
  }

  private handleDownstreamChange = (detail: DownstreamChangeDetail) => {
    const activeContainer = this.getActiveContainer()
    if (
      !detail ||
      !this.isConnected ||
      this.store !== detail.store ||
      this.creationInFlight ||
      (activeContainer?.sameTerm(detail.subject) !== true &&
        this.subject?.sameTerm(detail.subject) !== true)
    ) return

    this.sidebar?.refreshResources?.(detail.subject)
    if (activeContainer?.sameTerm(detail.subject) !== true) return
    const containerView = this.resourceTarget?.querySelector('folder-pane-container') as
      (HTMLElement & { refresh?: (reloadFromServer?: boolean) => Promise<void> }) | null
    void containerView?.refresh?.(false)
  }

  private subscribeToContainerChanges (container = this.subject) {
    const store = this.store
    if (!store || !container) return
    const updater = store.updater
    if (!updater) return
    let registrations = downstreamRegistrations.get(store)
    if (!registrations) {
      registrations = new Map()
      downstreamRegistrations.set(store, registrations)
    }
    let registration = registrations.get(container.uri)
    if (!registration) {
      registration = { container, views: new Set() }
      registrations.set(container.uri, registration)
      updater.addDownstreamChangeListener(container, () => {
        const detail = { store, subject: container }
        for (const view of registration!.views) view.handleDownstreamChange(detail)
      })
    }
    registration.views.add(this)
    this.downstreamSubscriptions.add(registration)
  }

  private handleCreatePane = async (event: Event) => {
    event.stopPropagation()
    if (this.creationInFlight || !authn.currentUser()) return
    const pane = (event as CustomEvent<{ pane?: PaneDefinition }>).detail?.pane
    if (!pane?.mintNew) return
    const container = this.getActiveContainer()
    const dom = this.ownerDocument
    const statusArea = this.statusArea
    if (!container || !statusArea) return
    this.creationInFlight = true
    this.updateUploadAvailability()
    const dialogGeneration = this.renderGeneration
    const paneName = getPaneLabel(pane)
    const addButton = this.renderRoot
      .querySelector('folder-pane-storage-header')
      ?.shadowRoot
      ?.querySelector<HTMLElement>('.folder-pane-storage-header-add-button')
    const restoreAddButtonFocus = () => {
      requestAnimationFrame(() => addButton?.focus())
    }
    try {
      const name = await new Promise<string | false | undefined>(resolve => {
        showDialog(FolderPaneCreateDialog, {
          props: { label: paneName },
          onClose: resolve
        })
      })
      if (!name) {
        restoreAddButtonFocus()
        return
      }
      if (!authn.currentUser()) return
      if (dialogGeneration !== this.renderGeneration ||
        this.getActiveContainer()?.sameTerm(container) !== true) return
      if (!isSafeCreationName(name)) {
        setMintStatus(statusArea, 'error', invalidCreationNameMessage)
        return
      }
      const operationGeneration = ++this.renderGeneration
      this.contentBusy = false
      this.contentAnnouncement = ''
      this.clearContentForCreation()
      const created = await mintPaneInstance({
        context: this.browserContext!,
        container,
        pane,
        name,
        noun: paneName,
        statusArea,
        me: authn.currentUser() ?? undefined,
        dom
      })
      const stillOwnsNavigation = operationGeneration === this.renderGeneration &&
        this.getActiveContainer()?.sameTerm(container) === true
      await this.showCreatedResource({
        container,
        ...created,
        pane,
        newInstance: stillOwnsNavigation ? created.newInstance : undefined
      })
    } catch (error) {
      debug.error('Unable to create folder-pane resource', error)
      if (!(error instanceof PaneMintError) && this.statusArea) {
        setMintStatus(this.statusArea, 'error', `Unable to create ${paneName}: ${error instanceof Error ? error.message : String(error)}`)
      }
    } finally {
      this.creationInFlight = false
      this.updateUploadAvailability()
    }
  }

  private handleUpload = (event: Event) => {
    event.stopPropagation()
    if (this.creationInFlight || !authn.currentUser()) return
    const input = this.ownerDocument.createElement('input')
    input.type = 'file'
    input.multiple = true
    input.addEventListener('change', () => {
      void this.uploadFiles(Array.from(input.files ?? []), true)
    })
    input.click()
  }

  private handleDroppedFiles = (event: Event) => {
    event.stopPropagation()
    const files = (event as CustomEvent<{ files: File[] }>).detail?.files ?? []
    void this.uploadFiles(files, false)
  }

  private handleUploadRejected = (event: Event) => {
    event.stopPropagation()
    const message = (event as CustomEvent<{ message?: string }>).detail?.message
    if (message && this.statusArea) setMintStatus(this.statusArea, 'error', message)
  }

  private handleResourceDeleted = (event: Event) => {
    const resource = (event as CustomEvent<{ resource?: NamedNode }>).detail?.resource
    if (!resource) return

    const parent = resource.dir()
    const activeContainer = this.getActiveContainer()
    if (parent) {
      this.sidebar?.refreshResources?.(parent)
    }

    const containerView = this.resourceTarget?.querySelector('folder-pane-container') as
      (HTMLElement & { refresh?: () => void }) | null
    if (parent && activeContainer?.sameTerm(parent)) {
      void containerView?.refresh?.()
    }

    const selectedApplicationContainer = this.selectedResource &&
      getApplicationContainerForSubject(this.selectedResource)
    if (!this.selectedResource?.sameTerm(resource) && selectedApplicationContainer !== resource.uri) return
    this.renderGeneration = invalidateRenderRequest(this.renderGeneration)
    const container = parent ?? this.subject
    if (container) {
      this.selectedResource = container
      this.showSubject(container, undefined, false, true)
    } else {
      this.selectedResource = undefined
    }
  }

  private async uploadFiles (files: File[], openUploadedResource: boolean) {
    if (this.creationInFlight || !authn.currentUser() || !this.canCreate) return
    const container = this.getActiveContainer()
    const statusArea = this.statusArea
    const resourceLogic = this.resourceLogic
    if (!files.length || !container || !statusArea || !this.store || !resourceLogic) return

    const validFiles = files.filter(file => isSafeCreationName(file.name))
    const invalidFiles = files.filter(file => !isSafeCreationName(file.name))
    const errors = invalidFiles.map(file => `${file.name}: ${invalidCreationNameMessage}`)
    if (!validFiles.length) {
      if (errors.length) setMintStatus(statusArea, 'error', errors.join('; '))
      return
    }

    this.creationInFlight = true
    this.updateUploadAvailability()
    const uploadGeneration = this.renderGeneration
    const uploadContext = this.browserContext
    let remaining = validFiles.length
    const finish = () => {
      remaining--
      if (remaining === 0) {
        this.creationInFlight = false
        this.updateUploadAvailability()
        if (statusArea.dataset.status === 'progress') statusArea.replaceChildren()
      }
    }

    setMintStatus(statusArea, 'progress', `Uploading ${validFiles.length} file${validFiles.length === 1 ? '' : 's'}`)
    try {
      const results = await resourceLogic.uploadFiles(validFiles, container.uri)
      for (const result of results) {
        if (!result.success) {
          const prefix = result.error.destinationUri
            ? `Upload failed while putting ${result.error.destinationUri}`
            : `Upload failed for ${result.file.name}`
          const message = result.error.status === 413
            ? `${prefix}: storage quota was exceeded. ${result.error.message}`
            : result.error.status
              ? `${prefix} (HTTP ${result.error.status}). ${result.error.message}`
              : `${prefix}. ${result.error.message}`
          errors.push(message)
          finish()
          continue
        }

        try {
          const canNavigateToUpload = this.renderGeneration === uploadGeneration &&
            this.browserContext === uploadContext
          await this.showCreatedResource({
            container,
            containedResource: this.store.sym(result.uploadedUri),
            newInstance: openUploadedResource && validFiles.length === 1 && canNavigateToUpload
              ? this.store.sym(result.uploadedUri)
              : undefined
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          errors.push(`Uploaded ${result.file.name}, but could not refresh the folder: ${message}`)
        } finally {
          finish()
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      errors.push(`Unable to upload files: ${message}`)
      while (remaining > 0) finish()
    }
    if (errors.length) setMintStatus(statusArea, 'error', errors.join('; '))
  }

  protected updated (changedProperties: PropertyValues<this>) {
    if (changedProperties.has('layout')) {
      const containerView = this.resourceTarget?.querySelector<FolderPaneContainer>(':scope > folder-pane-container')
      if (containerView) containerView.layout = this.layout
    }

    if (
      (changedProperties.has('subject') || changedProperties.has('browserContext')) &&
      this.subject
    ) {
      this.subscribeToContainerChanges()
      void this.showInitialContainer(this.subject)
      return
    }

    if (changedProperties.has('selectedResource')) {
      const activeContainer = this.getActiveContainer()
      if (activeContainer) this.subscribeToContainerChanges(activeContainer)
    }

    if (changedProperties.has('fullView') && changedProperties.get('fullView') !== undefined) {
      if (this.selectedResource) {
        void this.showResourceInContentView(this.selectedResource)
      } else if (this.subject) {
        this.renderContainerView(this.subject)
      }
    }
  }

  private getStandaloneBreadcrumbRoot (subject: NamedNode): NamedNode {
    try {
      const url = new URL(subject.uri)
      const pathSegments = url.pathname.split('/').filter(Boolean)
      if (pathSegments.length <= 1) return subject
      return this.store?.sym(`${url.origin}/${pathSegments[0]}/`) ?? subject
    } catch {
      return subject
    }
  }

  // Lit never renders inside these targets; panes, explorers and containers
  // are inserted imperatively, and Lit-rendered errors sit beside them.
  private get resourceTarget () {
    return this.fullView ? this.fullViewTarget : this.contentView
  }

  private showContentError (error: ContentError, clearContent = true) {
    this.contentBusy = false
    if (clearContent) this.resourceTarget?.replaceChildren()
    let activeElement = this.ownerDocument.activeElement
    const focusWasInView = !!activeElement && this.contains(activeElement)
    while (activeElement?.shadowRoot?.activeElement) {
      activeElement = activeElement.shadowRoot.activeElement
    }
    this.contentErrorFocusTarget = focusWasInView && activeElement instanceof HTMLElement
      ? activeElement
      : null
    this.contentError = error
  }

  private renderAccessDeniedScreen () {
    this.showContentError({
      title: 'Access denied',
      message: 'You do not have access to the contents of this container.'
    })
  }

  private async loadResource (resource: NamedNode, retryFailed = false): Promise<void> {
    const store = this.store
    if (!store) return
    const fetcher = store.fetcher
    const document = resource.doc()
    const previousStatements = store.statementsMatching(
      undefined, undefined, undefined, document
    ).slice()
    // A failed request can be cached by rdflib. Do not clear it during normal
    // navigation: persistent failures such as CORS errors should settle once
    // instead of causing a new request on every render. An explicit retry is
    // the point at which the cached failure should be discarded.
    if (retryFailed) clearFailedResource(fetcher, resource)
    const baselineStatements = store.statementsMatching(
      undefined, undefined, undefined, document
    ).slice()
    try {
      await fetcher.load(resource)
    } catch (error) {
      const response = typeof error === 'object' && error !== null
        ? error as { status?: number, response?: { status?: number } }
        : undefined
      const status = response?.status ?? response?.response?.status
      const currentStatements = store.statementsMatching(
        undefined, undefined, undefined, document
      )
      const documentWasUpdated = documentSnapshotSignature(currentStatements) !==
        documentSnapshotSignature(baselineStatements)
      if (previousStatements.length > 0 && !documentWasUpdated &&
        !isAccessDeniedError(error) && status !== 404 && status !== 410) {
        store.removeMatches(undefined, undefined, undefined, document)
        previousStatements.forEach(statement => {
          store.add(statement.subject, statement.predicate, statement.object, statement.graph)
        })
        log.warn('Unable to refresh resource; keeping the last known content: ' + error)
        return
      }
      if (documentWasUpdated) {
        log.warn('Unable to refresh resource; keeping newer document content: ' + error)
      }
      if (!retryFailed || !isAccessDeniedError(error) || !authn.currentUser()) throw error
      await fetcher.load(resource, { force: true, clearPreviousData: true })
    }
  }

  private clearContentError = (restoreFocus = true) => {
    this.contentError = undefined
    if (!restoreFocus) {
      this.contentErrorFocusTarget = null
      return
    }
    const focusTarget = this.contentErrorFocusTarget
    this.contentErrorFocusTarget = null
    if (focusTarget?.isConnected) void this.updateComplete.then(() => focusTarget.focus())
  }

  private retryContent = () => {
    const retry = this.contentError?.retry
    if (retry) {
      this.clearContentError(false)
      retry()
      return
    }

    const selectedResource = this.selectedResource
    const subject = this.subject
    if (!selectedResource && !subject) return
    this.clearContentError()
    if (selectedResource) {
      void this.showResourceInContentView(selectedResource, undefined, false, true)
    } else if (subject) {
      if (this.store) clearFailedResource(this.store.fetcher, subject)
      void this.showInitialContainer(subject)
    }
  }

  /**
   * Select the resource returned by a pane's mintNew implementation. Some
   * panes (notably long chat) mint a resource inside the new document rather
   * than the container URI itself, so routing this through the normal
   * selection path is important.
   */
  openCreatedResource (resource: NamedNode, pane?: PaneDefinition) {
    this.searchQuery = ''
    // Some minting panes (e.g. Dokieli) delegate viewing to another pane and
    // have no render(); let the relevant-pane lookup choose in that case.
    // Resolve the pane again from the registry. Creation menu entries can be
    // replaced while the async mint is running; retaining that stale object
    // lets a different relevant pane (notably profile for pad indexes) win.
    const registeredPane = pane?.name
      ? this.browserContext?.session.paneRegistry.byName(pane.name)
      : undefined
    const currentPane = typeof registeredPane?.render === 'function'
      ? registeredPane
      : pane
    // Explicitly opening a freshly-created resource must preserve its subject.
    // Indexed panes such as Pad use `index.ttl#this`; mapping that subject back
    // to the folder would render the pane against a container with no pad data.
    this.showSubject(
      resource,
      typeof currentPane?.render === 'function' ? currentPane : undefined,
      true
    )
  }

  /**
   * The storage header belongs to the explorer, while its actions apply to
   * the container currently being viewed. A document selection has no
   * writable container of its own, so use its parent when it remains within
   * the explorer root; otherwise retain the last browsed container.
   */
  getActiveContainer (): NamedNode | undefined {
    const selected = this.selectedResource
    const applicationContainerUri = selected ? getApplicationContainerForSubject(selected) : undefined
    if (applicationContainerUri && this.store) {
      return this.store.sym(applicationContainerUri)
    }
    if (selected && this.resourceLogic && isContainerResource(selected, this.resourceLogic)) {
      return selected
    }

    const root = this.fullView ? this.standaloneBreadcrumbRoot : this.subject
    const parent = selected?.dir()
    const rootUri = root?.uri.endsWith('/') ? root.uri : `${root?.uri}/`
    if (root && parent && rootUri && parent.uri.startsWith(rootUri)) {
      return parent
    }

    return this.subject && this.resourceLogic && !isContainerResource(this.subject, this.resourceLogic)
      ? this.subject.dir() ?? undefined
      : this.subject
  }

  private refreshCreationPermission (force = false) {
    const container = this.getActiveContainer()
    const resourceLogic = this.browserContext?.session.logic.resource
    if (
      !force &&
      container &&
      resourceLogic &&
      this.permissionRequest?.containerUri === container.uri &&
      this.permissionRequest.resourceLogic === resourceLogic
    ) return

    const permissionGeneration = ++this.permissionGeneration
    this.setCanCreate(false)
    this.permissionRequest = container && resourceLogic
      ? { containerUri: container.uri, resourceLogic }
      : undefined
    if (!container || !resourceLogic) return

    void resourceLogic.fetchMetadata(container)
      .then(metadata => {
        if (
          permissionGeneration === this.permissionGeneration &&
          this.getActiveContainer()?.sameTerm(container) === true
        ) {
          this.setCanCreate(metadata.access.canEdit)
        }
      })
      .catch(error => {
        if (permissionGeneration === this.permissionGeneration) {
          this.permissionRequest = undefined
          debug.warn('Unable to determine folder creation permission', error)
        }
      })
  }

  private updateUploadAvailability () {
    const containerView = this.resourceTarget?.querySelector('folder-pane-container') as
      (FolderPaneContainer & { subject?: NamedNode, uploadBusy?: boolean }) | null
    const activeContainer = this.getActiveContainer()
    if (!containerView) return
    containerView.canUpload = this.canCreate &&
      !this.creationInFlight &&
      !!activeContainer &&
      containerView.subject?.sameTerm(activeContainer) === true
    containerView.uploadBusy = this.creationInFlight
  }

  private setCanCreate (canCreate: boolean) {
    this.canCreate = canCreate
    this.updateUploadAvailability()
  }

  clearContentForCreation () {
    this.resourceTarget?.replaceChildren()
  }

  /**
   * Reload the server-backed container listing after a pane minted a new
   * resource, refresh the sidebar and container view, then open the result.
   */
  async showCreatedResource ({ container, containedResource, newInstance, pane }: CreatedResource) {
    const store = this.store
    if (!store) return
    const navigationGeneration = this.renderGeneration
    const navigationContext = this.browserContext
    const reload = async (resource: NamedNode): Promise<boolean> => {
      try {
        await store.fetcher.load(resource, { force: true, clearPreviousData: true })
        return true
      } catch (error) {
        log.warn('Unable to reload ' + resource.uri + ': ' + error)
        return false
      }
    }

    const confirmed = await reload(container)
    if (containedResource.uri.endsWith('/')) {
      await reload(containedResource)
      // Panes may probe their new documents before writing them; forget those
      // cached 404s so rendering loads what the pane actually created.
      const members = store.each(containedResource, ns.ldp('contains'), undefined, containedResource.doc())
      for (const member of members) {
        if (member.termType === 'NamedNode' && store.fetcher.getState(member.value) === 'failed') {
          store.fetcher.unload(member as NamedNode)
        }
      }
    }

    this.sidebar?.refreshResources?.(container)
    const containerView = this.resourceTarget?.querySelector('folder-pane-container') as
      (HTMLElement & { refresh?: () => void, addOptimisticResource?: (resource: NamedNode) => void }) | null
    if (!confirmed && containerView?.addOptimisticResource) {
      containerView.addOptimisticResource(containedResource)
    }
    if (confirmed) {
      containerView?.refresh?.()
    }
    if (
      newInstance &&
      this.isConnected &&
      this.renderGeneration === navigationGeneration &&
      this.browserContext === navigationContext
    ) {
      this.openCreatedResource(newInstance, pane)
    }
  }

  private renderContainerView (selectedResource: NamedNode) {
    const target = this.resourceTarget
    if (!target) return

    this.contentError = undefined
    this.activePaneName = undefined
    const containerView = document.createElement('folder-pane-container') as FolderPaneContainer

    containerView.subject = selectedResource
    containerView.resourceLogic = this.resourceLogic ?? null
    containerView.browserContext = this.browserContext
    const activeContainer = this.getActiveContainer()
    containerView.canUpload = this.canCreate &&
      !!activeContainer &&
      selectedResource.sameTerm(activeContainer)
    containerView.uploadBusy = this.creationInFlight
    containerView.view = this.containerView
    containerView.searchQuery = this.searchQuery
    containerView.layout = this.layout

    this.showingContainer = true
    target.replaceChildren(containerView)
    this.contentBusy = false
    this.contentAnnouncement = 'Content loaded.'
    this.requestUpdate()
  }

  private async showInitialContainer (subject: NamedNode) {
    const generation = ++this.initialLoadGeneration

    if (isJavaScriptFile(subject)) {
      this.showSubject(subject)
      return
    }

    if (!this.store || !this.resourceLogic) return

    const renderGeneration = this.renderGeneration
    this.contentBusy = true
    this.contentAnnouncement = ''

    try {
      await this.loadResource(subject)
    } catch (error) {
      if (generation !== this.initialLoadGeneration || !this.subject?.sameTerm(subject)) return
      if (isAccessDeniedError(error)) {
        const target = this.resourceTarget
        if (target) this.renderAccessDeniedScreen()
        return
      }
      log.error('Unable to load storage container: ' + error)
      this.showContentError({
        title: 'Unable to load this folder',
        message: 'The folder could not be loaded. Try again.'
      })
      return
    } finally {
      if (
        generation === this.initialLoadGeneration &&
        renderGeneration === this.renderGeneration &&
        this.subject?.sameTerm(subject)
      ) {
        this.contentBusy = false
        if (!this.contentError) this.contentAnnouncement = 'Content loaded.'
      }
    }

    if (generation !== this.initialLoadGeneration || !this.subject?.sameTerm(subject)) return
    this.sidebar?.refreshResources?.()
    this.requestUpdate()
    if (!this.selectedResource) {
      if (!isContainerResource(subject, this.resourceLogic) || getApplicationSubjectForContainer(subject, this.resourceLogic)) {
        this.showSubject(subject)
      } else {
        this.selectedResource = subject
        this.renderContainerView(subject)
      }
    }
  }

  private async renderExplorerInto (
    target: HTMLElement,
    subject: NamedNode,
    pane: PaneDefinition | undefined,
    options: ExplorerRenderOptions = {}
  ) {
    if (!this.browserContext) return

    const relevantPanes = await getRelevantPanes(subject, this.browserContext, {
      fallbackPaneName: 'internal'
    })
    if (options.isCurrent && !options.isCurrent()) return
    const selectedPane = pane || getPreferredPane(subject, this.browserContext, relevantPanes)
    if (!selectedPane) {
      this.renderExplorerError(subject, 'No pane is available to display this resource.')
      return
    }
    this.activePaneName = selectedPane.name
    this.requestUpdate()

    let paneElement: HTMLElement
    try {
      paneElement = selectedPane.render(subject, this.browserContext, options.paneOptions || {})
    } catch (error) {
      log.error('Unable to render selected pane: ' + error)
      this.renderExplorerError(subject, 'The selected pane could not render this resource.')
      return
    }

    const provider = target.ownerDocument.createElement('solid-ui-file-explorer-provider') as FileExplorerProvider
    const menuItems = await preparePaneMenuItems({
      subject,
      context: this.browserContext,
      panes: relevantPanes,
      openPane: (paneSubject, paneName) => {
        provider.dispatchEvent(new CustomEvent(FILE_EXPLORER_OPEN_PANE_EVENT, {
          bubbles: true,
          composed: true,
          detail: { subjectUri: paneSubject.uri, paneName }
        }))
      }
    })

    provider.addEventListener(FILE_EXPLORER_BACK_EVENT, event => {
      if (!isExplorerEvent(event, provider)) return
      event.stopPropagation()
      // Return to the container that owns the displayed resource. Using the
      // explorer root here loses the user's position for resources in nested
      // containers.
      const parentContainer = this.getActiveContainer() || this.subject || subject
      this.renderGeneration++
      this.selectedResource = parentContainer
      this.renderContainerView(parentContainer)
    })
    provider.addEventListener(FILE_EXPLORER_OPEN_PANE_EVENT, event => {
      if (!isExplorerEvent(event, provider)) return
      event.stopPropagation()
      const detail = (event as CustomEvent<{ subjectUri: string, paneName: string }>).detail
      const paneName = detail?.paneName
      const nextPane = paneName ? this.browserContext?.session.paneRegistry.byName(paneName) : undefined
      if (nextPane) {
        this.showSubject(this.store?.sym(detail.subjectUri) ?? subject, nextPane, true)
      }
    })

    composeExplorer(provider, {
      context: this.browserContext,
      subjectUri: subject.uri,
      pane: selectedPane,
      relevantPanes,
      header: options.showHeader === false || selectedPane.name === 'folder'
        ? undefined
        : {
            paneIcon: menuItems.find(item => item.key === selectedPane.name)?.icon,
            menuItems,
            showBack: !this.fullView || !this.subject?.sameTerm(this.selectedResource ?? subject)
          },
      paneElement
    })
    if (options.isCurrent && !options.isCurrent()) return
    this.contentError = undefined
    this.showingContainer = false
    target.replaceChildren(provider)
  }

  private renderExplorerError (subject: NamedNode, message: string) {
    this.showContentError({ title: message, message: subject.uri })
  }

  private async showResourceInContentView (
    selectedResource: NamedNode,
    pane?: PaneDefinition,
    indexRequested = false,
    retryFailed = false,
    forceContainer: boolean | 'selection' = false
  ) {
    const renderGeneration = ++this.renderGeneration
    this.contentBusy = true
    this.contentAnnouncement = ''

    try {
      const target = this.resourceTarget
      const browserContext = this.browserContext
      if (!target || !this.store || !this.resourceLogic || !browserContext) return

      const request: RenderRequest = {
        generation: renderGeneration,
        subjectUri: selectedResource.uri,
        context: this.browserContext
      }
      const isCurrentSelection = (candidate: NamedNode) =>
        isCurrentRenderRequest(
          request,
          this.renderGeneration,
          this.selectedResource?.uri,
          this.browserContext
        ) && candidate.uri === request.subjectUri

      if (!isCurrentSelection(selectedResource)) return

      if (
        this.subject?.sameTerm(selectedResource) &&
        !pane &&
        !indexRequested &&
        isContainerResource(selectedResource, this.resourceLogic) &&
        !getApplicationSubjectForContainer(selectedResource, this.resourceLogic)
      ) {
        this.renderContainerView(selectedResource)
        return
      }

      // A pane supplied by an explicit creation or pane-selection action is
      // authoritative. In particular, freshly created text resources can
      // briefly inherit container metadata while the store is refreshed.
      // Some servers report file resources as containers. Keep known file
      // types out of the folder branch so pane selection can run normally.
      if (
        isContainerResource(selectedResource, this.resourceLogic) &&
        (pane?.name !== 'source' || indexRequested)
      ) {
        try {
          await this.loadResource(selectedResource, retryFailed)
        } catch (error) {
          if (!isCurrentSelection(selectedResource)) return
          if (isAccessDeniedError(error)) {
            this.renderAccessDeniedScreen()
            return
          }
          log.error('Unable to load selected container: ' + error)
          this.showContentError({
            title: 'Unable to load this folder',
            message: 'The folder could not be loaded. Try again.'
          })
          return
        }

        if (!isCurrentSelection(selectedResource)) return
        this.sidebar?.refreshResources?.()

        const application = !pane
          ? getApplicationSubjectForContainer(selectedResource, this.resourceLogic, indexRequested)
          : undefined

        if (forceContainer === true || (forceContainer === 'selection' && !application)) {
          this.renderContainerView(selectedResource)
          return
        }

        if (pane?.name === 'folder') {
          this.renderContainerView(selectedResource)
          return
        }

        if (application) {
          const applicationSubject = this.store.sym(application.uri)
          try {
            await this.loadResource(applicationSubject.doc(), retryFailed)
          } catch (error) {
            if (!isCurrentSelection(selectedResource)) return
            if (isAccessDeniedError(error)) {
              this.renderAccessDeniedScreen()
              return
            }
            log.error('Unable to load container application document: ' + error)
            if (application.verifySubject) {
              this.showContentError({
                title: 'Unable to load this folder',
                message: 'The details document could not be loaded. Try again.'
              })
              return
            }
          }
          if (!isCurrentSelection(selectedResource)) return
          if (application.verifySubject && !this.store.findTypeURIs(applicationSubject)[ns.sched('SchedulableEvent').uri]) {
            this.renderContainerView(selectedResource)
          } else {
            await this.renderExplorerInto(target, applicationSubject, pane, {
              isCurrent: () => isCurrentSelection(selectedResource),
              showHeader: false
            })
          }
          return
        }

        const relevantPanes = await getRelevantPanes(selectedResource, browserContext, {
          fallbackPaneName: 'internal'
        })
        if (!isCurrentSelection(selectedResource)) return

        const selectedPane = pane || getPreferredPane(selectedResource, browserContext, relevantPanes)
        if (selectedPane?.name !== 'folder') {
          await this.renderExplorerInto(target, selectedResource, selectedPane, {
            isCurrent: () => isCurrentSelection(selectedResource),
            // Contents and Slideshow render the container itself and do not
            // need a second explorer header. Other container panes still do.
            showHeader: selectedPane?.name !== 'slideshow'
          })
          return
        }

        this.renderContainerView(selectedResource)
        return
      }

      try {
        await this.loadResource(selectedResource, retryFailed)
      } catch (error) {
        if (!isCurrentSelection(selectedResource)) return
        if (isAccessDeniedError(error)) {
          this.renderAccessDeniedScreen()
          return
        }
        log.warn('Unable to load selected resource metadata: ' + error)
      }

      if (!isCurrentSelection(selectedResource)) return
      const sourcePane = isJavaScriptFile(selectedResource)
        ? this.browserContext?.session.paneRegistry.byName('source')
        : undefined
      if (!pane && isJavaScriptFile(selectedResource) && !sourcePane) {
        this.renderExplorerError(selectedResource, 'The Source pane is unavailable to display this JavaScript file.')
        return
      }
      await this.renderExplorerInto(target, selectedResource, pane || sourcePane, {
        isCurrent: () => isCurrentSelection(selectedResource),
        // Application subjects such as index.ttl#this and details.ttl#event
        // are already represented by the folder-pane storage header. Ordinary
        // resource panes retain the explorer header.
        showHeader: !getApplicationContainerForSubject(selectedResource)
      })
    } catch (error) {
      log.error('Unable to render selected resource: ' + error)
      if (renderGeneration === this.renderGeneration && this.resourceTarget) {
        if (isAccessDeniedError(error)) {
          this.renderAccessDeniedScreen()
          return
        }
        this.renderExplorerError(selectedResource, 'Unable to display the selected resource.')
      }
    } finally {
      if (renderGeneration === this.renderGeneration) {
        this.contentBusy = false
        if (!this.contentError) this.contentAnnouncement = 'Content loaded.'
      }
    }
  }

  private showSubject (
    resource: NamedNode,
    pane?: PaneDefinition,
    preserveSubject = false,
    forceContainer: boolean | 'selection' = false
  ) {
    // `container/index.ttl#this` is rendered exactly like selecting its container,
    // so indexed panes never show the file-explorer header on either route.
    const useIndexedApplication = !preserveSubject
    const indexedContainerUri = preserveSubject ? undefined : getIndexedContainer(resource)
    const indexedContainer = useIndexedApplication && indexedContainerUri && this.store
      ? this.store.sym(indexedContainerUri)
      : undefined
    const subject = indexedContainer ?? resource
    const hasIndexedContainer = indexedContainerUri !== null && indexedContainerUri !== undefined
    const indexRequested = hasIndexedContainer || (useIndexedApplication && !indexedContainer &&
      !!this.resourceLogic &&
      isContainerResource(resource, this.resourceLogic) &&
      this.resourceLogic.containerHasIndexDocument(resource))
    this.selectedResource = subject
    // Render directly so re-selecting the same resource still replaces the content target.
    void this.showResourceInContentView(
      subject,
      pane,
      !!indexedContainer || indexRequested,
      false,
      forceContainer
    )
  }

  private handleResourceSelected = (event: CustomEvent<{ resource: NamedNode }>) => {
    const resource = event.detail?.resource
    if (!resource) return
    event.stopPropagation()
    this.searchQuery = ''
    const forceContainer = !!this.resourceLogic?.isContainer(resource) &&
      !this.resourceLogic?.containerHasIndexDocument(resource)
    this.showSubject(resource, undefined, false, forceContainer ? 'selection' : false)
  }

  private handleResourceOpenPane = (event: CustomEvent<{ resource: NamedNode, paneName: string }>) => {
    const resource = event.detail?.resource
    const paneName = event.detail?.paneName
    const pane = paneName ? this.browserContext?.session.paneRegistry.byName(paneName) : undefined
    if (!resource || !pane) return
    event.stopPropagation()
    this.searchQuery = ''
    if (pane.name === 'folder') {
      this.showSubject(resource, pane, true)
      return
    }
    // Some minting panes (e.g. Dokieli) delegate viewing to another pane and
    // have no render(); let the relevant-pane lookup choose in that case.
    this.showSubject(resource, typeof pane?.render === 'function' ? pane : undefined, true)
  }

  private setContainerView (view: 'grid' | 'list') {
    this.containerView = view
    const container = this.resourceTarget?.querySelector('folder-pane-container') as FolderPaneContainer | null
    if (container) container.view = view
  }

  private handleSelectHome = () => {
    this.searchQuery = ''
    const home = this.subject && this.standaloneBreadcrumbRoot?.sameTerm(this.subject)
      ? this.subject
      : this.standaloneBreadcrumbRoot
    if (home) this.showSubject(home, undefined, false, true)
  }

  private handleSearch = (event: CustomEvent<{ query: string }>) => {
    event.stopPropagation()
    this.searchQuery = event.detail?.query || ''
    const container = this.resourceTarget?.querySelector('folder-pane-container') as FolderPaneContainer | null
    if (container) container.searchQuery = this.searchQuery
  }

  private handleSelectBreadcrumbResource = (event: CustomEvent<{ resource: NamedNode }>) => {
    const resource = event.detail?.resource
    if (!resource) return
    event.stopPropagation()
    const forceContainer = !!this.resourceLogic?.isContainer(resource)
    this.showSubject(resource, undefined, false, forceContainer)
  }

  private handleContainerViewChange = (event: CustomEvent<{ view: 'grid' | 'list' }>) => {
    const view = event.detail?.view
    if (!view) return
    event.stopPropagation()
    this.setContainerView(view)
  }

  private get sidebarAvailableWidth () {
    const shell = this.renderRoot.querySelector<HTMLElement>('.folder-pane-main-content')
    const divider = this.renderRoot.querySelector<HTMLElement>('.folder-pane-sidebar-resizer')
    return (shell?.clientWidth ?? 0) - (divider?.getBoundingClientRect().width ?? 0)
  }

  private resizeSidebar (width: number) {
    this.sidebarWidth = clampSidebarWidth(width, this.sidebarAvailableWidth)
  }

  private updateSidebarBounds = () => {
    if (!this.isConnected) return
    this.sidebarMaximumWidth = clampSidebarWidth(MAX_SIDEBAR_WIDTH, this.sidebarAvailableWidth)
    this.resizeSidebar(this.sidebarWidth)
  }

  private handleSidebarPointerDown = (event: PointerEvent) => {
    if (!this.isConnected || this.sidebarCollapsed || this.sidebarDrag ||
      event.button !== 0 || !event.isPrimary) return
    event.preventDefault()
    const separator = event.currentTarget as HTMLElement
    separator.setPointerCapture(event.pointerId)
    separator.focus()
    this.sidebarDrag = {
      separator,
      pointerId: event.pointerId,
      startX: event.clientX,
      startWidth: this.sidebarWidth
    }
    this.requestUpdate()
  }

  private handleSidebarPointerMove = (event: PointerEvent) => {
    const drag = this.sidebarDrag
    if (!this.isConnected || this.sidebarCollapsed || !drag || drag.pointerId !== event.pointerId) return
    this.resizeSidebar(drag.startWidth + event.clientX - drag.startX)
  }

  private finishSidebarResize () {
    const drag = this.sidebarDrag
    if (!drag) return
    this.sidebarDrag = undefined
    if (drag.separator.hasPointerCapture(drag.pointerId)) {
      drag.separator.releasePointerCapture(drag.pointerId)
    }
    if (this.isConnected) this.requestUpdate()
  }

  private handleSidebarPointerEnd = (event: PointerEvent) => {
    if (this.sidebarDrag?.pointerId === event.pointerId) this.finishSidebarResize()
  }

  private handleSidebarResizeKey = (event: KeyboardEvent) => {
    if (!this.isConnected || this.sidebarCollapsed || this.sidebarDrag ||
      event.altKey || event.ctrlKey || event.metaKey) return
    let width: number
    switch (event.key) {
      case 'ArrowLeft': width = this.sidebarWidth - SIDEBAR_RESIZE_STEP; break
      case 'ArrowRight': width = this.sidebarWidth + SIDEBAR_RESIZE_STEP; break
      case 'Home': width = MIN_SIDEBAR_WIDTH; break
      case 'End': width = MAX_SIDEBAR_WIDTH; break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    this.resizeSidebar(width)
  }

  private handleSidebarToggle = async (event: Event) => {
    event.stopPropagation()
    const sidebar = this.sidebar
    const resizer = this.renderRoot.querySelector<HTMLElement>('.folder-pane-sidebar-resize-handle')
    const focusWasInSidebar = !!sidebar && (
      sidebar.matches(':focus-within') ||
      sidebar.shadowRoot?.activeElement != null
    )
    const focusWasOnResizer = resizer === this.ownerDocument.activeElement
    this.finishSidebarResize()
    this.sidebarCollapsed = !this.sidebarCollapsed
    if (!this.sidebarCollapsed || (!focusWasInSidebar && !focusWasOnResizer)) return
    await this.updateComplete
    this.renderRoot.querySelector<HTMLButtonElement>('.folder-pane-sidebar-toggle')?.focus()
  }

  private handleFolderPaneResourceError = (event: CustomEvent<{
    title?: string
    message?: string
    retry?: () => void
  }>) => {
    event.stopPropagation()
    const title = event.detail?.title || 'Unable to load this folder'
    const message = event.detail?.message || 'The folder could not be loaded. Try again.'
    this.showContentError({
      title,
      message,
      retry: event.detail?.retry
    }, false)
  }

  render () {
    if (this.fullView) {
      return html`
        <folder-pane-provider
          .rootResource=${this.subject}
          .displayedResource=${this.displayedResource}
          .activeContainer=${this.getActiveContainer()}
          .view=${this.containerView}
          .searchQuery=${this.searchQuery}
          .canCreate=${this.canCreate}
        >
          ${this.renderStorageHeader()}
          ${this.renderContentError()}
          <div
            class="folder-pane-full-view"
            ?hidden=${!!this.contentError}
            aria-busy=${String(this.contentBusy)}
            aria-describedby=${this.fullViewStatusId}
            @resource-selected=${this.handleResourceSelected}
          ></div>
          <div class="folder-pane-status"></div>
          <div id=${this.fullViewStatusId} class="folder-pane-status-announcement" aria-live="polite" aria-atomic="true">
            ${this.contentBusy ? 'Loading content...' : nothing}
            ${this.contentAnnouncement
              ? html`<span class="sr-only">${this.contentAnnouncement}</span>`
              : nothing}
          </div>
        </folder-pane-provider>
      `
    }

    return html`
      <folder-pane-provider
        .rootResource=${this.subject}
        .displayedResource=${this.displayedResource}
        .activeContainer=${this.getActiveContainer()}
        .view=${this.containerView}
        .searchQuery=${this.searchQuery}
        .canCreate=${this.canCreate}
        .sidebarCollapsed=${this.sidebarCollapsed}
      >
        ${this.renderStorageHeader()}
        <div
          class="folder-pane-main-content"
          data-sidebar-collapsed=${String(this.sidebarCollapsed)}
          style=${`--folder-pane-sidebar-width: ${this.sidebarWidth}px`}
          @resource-selected=${this.handleResourceSelected}
          @folder-pane-resource-error=${this.handleFolderPaneResourceError}
          @folder-pane-toggle-sidebar=${this.handleSidebarToggle}
        >
          <folder-pane-sidebar
            id=${this.sidebarId}
            ?inert=${this.sidebarCollapsed}
            aria-hidden=${this.sidebarCollapsed ? 'true' : 'false'}
            .store=${this.store}
            .resourceLogic=${this.resourceLogic}
            .subject=${this.subject}
            .selectedResource=${this.displayedResource}
          ></folder-pane-sidebar>
          <div
            class="folder-pane-sidebar-resizer"
            data-resizing=${String(!!this.sidebarDrag)}
          >
            <div
              class="folder-pane-sidebar-resize-handle"
              role="separator"
              aria-orientation="vertical"
              aria-label="Resize navigation sidebar"
              aria-valuemin=${MIN_SIDEBAR_WIDTH}
              aria-valuemax=${this.sidebarMaximumWidth}
              aria-valuenow=${this.sidebarWidth}
              tabindex=${this.sidebarCollapsed ? -1 : 0}
              ?hidden=${this.sidebarCollapsed}
              ?inert=${this.sidebarCollapsed}
              @pointerdown=${this.handleSidebarPointerDown}
              @pointermove=${this.handleSidebarPointerMove}
              @pointerup=${this.handleSidebarPointerEnd}
              @pointercancel=${this.handleSidebarPointerEnd}
              @lostpointercapture=${this.handleSidebarPointerEnd}
              @keydown=${this.handleSidebarResizeKey}
            ></div>
            <button
              type="button"
              class="folder-pane-sidebar-toggle"
              aria-label=${this.sidebarCollapsed ? 'Expand navigation' : 'Collapse navigation'}
              aria-expanded=${String(!this.sidebarCollapsed)}
              aria-controls=${this.sidebarId}
              @click=${this.handleSidebarToggle}
            >
              <icon-lucide-chevron-left
                class=${`folder-pane-sidebar-toggle-icon${this.sidebarCollapsed ? ' folder-pane-sidebar-toggle-icon-collapsed' : ''}`}
                aria-hidden="true"
              ></icon-lucide-chevron-left>
            </button>
          </div>
          <div class="folder-pane-content-column">
            ${this.renderContentError()}
            <folder-pane-content
              role="region"
              .layout=${this.layout}
              aria-label="Folder content"
              ?hidden=${!!this.contentError}
              aria-busy=${String(this.contentBusy)}
              aria-describedby=${this.contentStatusId}
            ></folder-pane-content>
            <div class="folder-pane-status"></div>
            <div id=${this.contentStatusId} class="folder-pane-status-announcement" aria-live="polite" aria-atomic="true">
              ${this.contentBusy ? 'Loading content...' : nothing}
              ${this.contentAnnouncement
                ? html`<span class="sr-only">${this.contentAnnouncement}</span>`
                : nothing}
            </div>
          </div>
        </div>
      </folder-pane-provider>
    `
  }

  private renderStorageHeader () {
    const displayedResource = this.displayedResource
    const breadcrumbResource = displayedResource && getApplicationContainerForSubject(displayedResource)
      ? this.getActiveContainer()
      : displayedResource
    return html`
      <folder-pane-storage-header
        .subject=${this.subject}
        .breadcrumbRoot=${this.standaloneBreadcrumbRoot}
        .selectedResource=${breadcrumbResource}
        .breadcrumbResource=${breadcrumbResource}
        .browserContext=${this.browserContext}
        .paneList=${this.browserContext?.session.paneRegistry.list ?? []}
        .view=${this.containerView}
        .searchQuery=${this.searchQuery}
        .canCreate=${this.canCreate}
        .showViewControls=${this.showingContainer}
        .layout=${this.layout}
        @folder-pane-select-home=${this.handleSelectHome}
        @folder-pane-select-resource=${this.handleSelectBreadcrumbResource}
        @folder-pane-change-view=${this.handleContainerViewChange}
        @folder-pane-search=${this.handleSearch}
      ></folder-pane-storage-header>
    `
  }

  private renderContentError () {
    if (this.contentError) {
      return html`
        <div class="folder-pane-resource-error">
          <solid-ui-error-state
            .title=${this.contentError.title}
            .message=${this.contentError.message}
            @close=${this.clearContentError}
          >
            <button type="button" @click=${this.retryContent}>Retry</button>
          </solid-ui-error-state>
        </div>
      `
    }

    return nothing
  }
}
