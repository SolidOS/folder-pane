import type { NamedNode } from 'rdflib'
import type { DataBrowserContext, PaneDefinition } from 'pane-registry'
import { normalizeCreationName } from './creationSafety'

export type MintPaneInstanceOptions = {
  context: DataBrowserContext
  container: NamedNode
  pane: PaneDefinition
  name: string
  noun: string
  statusArea: HTMLElement
  me?: NamedNode
  dom: HTMLDocument
  mintTimeoutMs?: number
  /** Replacement is opt-in; the normal create flow never overwrites a known member. */
  allowReplacement?: boolean
}

export type MintedPaneInstance = {
  newBase: string
  newInstance: NamedNode
  /** The direct child of `container` that holds the new instance. */
  containedResource: NamedNode
}

export class PaneMintError extends Error {
  constructor (message: string, readonly cause?: unknown) {
    super(message)
    this.name = 'PaneMintError'
  }
}

type MintNew = NonNullable<PaneDefinition['mintNew']>
type MintNewResult = Awaited<ReturnType<MintNew>>

function getKnownDestinations (context: DataBrowserContext, container: NamedNode): Set<string> {
  const store = context.session.store
  if (typeof store.each !== 'function') return new Set()
  const members = store.each(container, store.sym('http://www.w3.org/ns/ldp#contains')) as NamedNode[]
  return new Set(members.map(member => member.uri))
}

function hasKnownDestinationConflict (knownDestinations: Set<string>, newBase: string): boolean {
  const withoutSlash = newBase.endsWith('/') ? newBase.slice(0, -1) : newBase
  return knownDestinations.has(newBase) || knownDestinations.has(withoutSlash)
}

function getNewInstanceBase (container: NamedNode, name: string): string {
  const normalizedName = normalizeCreationName(name)
  const containerUri = container.uri.endsWith('/') ? container.uri : `${container.uri}/`
  return `${containerUri}${encodeURIComponent(normalizedName)}/`
}

function isExtensionlessSourceFile (pane: PaneDefinition, name: string): boolean {
  if (pane.name?.toLowerCase() !== 'source') return false

  const fileName = name.trim().split('/').pop() ?? ''
  const extensionStart = fileName.lastIndexOf('.')
  return extensionStart <= 0 || extensionStart === fileName.length - 1
}

function createsContainer (pane: PaneDefinition): boolean {
  const name = pane.name?.toLowerCase()
  return name !== 'folder' && name !== 'source' && name !== 'dokieli'
}

/**
 * Legacy newThingUI containment rule: apps that create a folder of files are
 * contained as `newBase`; single-file results (source, dokieli) as themselves.
 */
function getContainedResource (
  container: NamedNode,
  newBase: string,
  newInstance: NamedNode,
  sym: (uri: string) => NamedNode
): NamedNode {
  const containerUri = container.uri.endsWith('/') ? container.uri : `${container.uri}/`
  const tail = newInstance.uri.startsWith(containerUri)
    ? newInstance.uri.slice(containerUri.length)
    : ''
  if (!tail) return sym(newBase)
  const firstSlash = tail.indexOf('/')
  if (firstSlash >= 0 && firstSlash < tail.length - 1) return sym(newBase)
  return sym(newInstance.doc().uri)
}

function getStatusMessage (statusArea: HTMLElement): HTMLElement {
  let message = statusArea.querySelector(':scope > .folder-pane-status-message') as HTMLElement | null
  if (!message) {
    message = statusArea.ownerDocument.createElement('div')
    message.className = 'folder-pane-status-message'
    statusArea.prepend(message)
  }
  return message
}

function setMintStatus (
  statusArea: HTMLElement,
  kind: 'progress' | 'success' | 'error',
  text: string
): HTMLElement {
  const dom = statusArea.ownerDocument
  const message = getStatusMessage(statusArea)
  statusArea.dataset.status = kind
  message.dataset.status = kind
  message.setAttribute('role', kind === 'error' ? 'alert' : 'status')
  if (kind === 'error') {
    const errorState = dom.createElement('solid-ui-error-state')
    errorState.setAttribute('title', text)
    errorState.addEventListener('close', () => statusArea.replaceChildren())
    message.replaceChildren(errorState)
    return message
  }
  const textElement = dom.createElement('span')
  textElement.className = kind === 'progress'
    ? 'folder-pane-status-text folder-pane-container-loading'
    : 'folder-pane-status-text'
  textElement.textContent = text
  message.replaceChildren(textElement)
  if (kind !== 'progress') {
    const dismiss = dom.createElement('solid-ui-button')
    dismiss.setAttribute('variant', 'ghost')
    dismiss.setAttribute('title', 'Dismiss')
    dismiss.setAttribute('aria-label', 'Dismiss')
    const icon = dom.createElement('icon-lucide-x')
    icon.setAttribute('slot', 'icon')
    dismiss.appendChild(icon)
    dismiss.addEventListener('click', () => statusArea.replaceChildren())
    message.appendChild(dismiss)
  }
  return message
}

async function createPaneContainer (
  context: DataBrowserContext,
  container: NamedNode,
  normalizedName: string,
  allowReplacement: boolean,
  knownDestinations: Set<string>
): Promise<string> {
  const response = await context.session.store.fetcher.webOperation('POST', container.uri, {
    data: ' ',
    contentType: 'text/turtle',
    headers: {
      Link: '<http://www.w3.org/ns/ldp#BasicContainer>; rel="type"',
      Slug: `${encodeURIComponent(normalizedName)}/`
    }
  })
  const location = response.headers.get('Location')
  if (!location) {
    throw new PaneMintError('The server did not provide a readable container location. The result is uncertain; refresh the folder before retrying.')
  }

  let assigned: URL
  try {
    assigned = new URL(location, container.uri)
  } catch (error) {
    throw new PaneMintError('The server returned an invalid container location.', error)
  }

  const parentUri = new URL(container.uri).href
  const parentBase = parentUri.endsWith('/') ? parentUri : `${parentUri}/`
  if (assigned.search || assigned.hash) {
    throw new PaneMintError('The server returned an invalid container location. The result is uncertain; refresh the folder before retrying.')
  }

  const effectiveNewBase = assigned.href.endsWith('/') ? assigned.href : `${assigned.href}/`
  const childPath = effectiveNewBase.startsWith(parentBase)
    ? effectiveNewBase.slice(parentBase.length)
    : ''
  if (childPath.length <= 1 || childPath.slice(0, -1).includes('/')) {
    throw new PaneMintError('The server returned a location outside the target folder. The result is uncertain; refresh the folder before retrying.')
  }
  if (!allowReplacement && hasKnownDestinationConflict(knownDestinations, effectiveNewBase)) {
    throw new PaneMintError('The server returned an existing container location. The result is uncertain; refresh the folder before retrying.')
  }
  return effectiveNewBase
}

async function mintWithTimeout (
  pane: PaneDefinition,
  context: DataBrowserContext,
  options: Parameters<MintNew>[1],
  timeoutMessage: string,
  timeoutMs: number
): Promise<MintNewResult | undefined> {
  let timeout: ReturnType<typeof setTimeout> | undefined
  try {
    const mintPromise = pane.mintNew!(context, options)
    return await Promise.race([
      mintPromise,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs)
      })
    ])
  } finally {
    if (timeout) clearTimeout(timeout)
  }
}

/**
 * Run a pane's mintNew with the pane-registry contract used by the legacy
 * newThingUI and the folder-pane prototype. `newInstance` is deliberately not
 * supplied: panes derive their own documents (e.g. `index.ttl#this`) from
 * `newBase`, and a container URI passed as `newInstance` makes them write to
 * the container itself.
 */
async function mintPaneInstance ({
  context,
  container,
  pane,
  name,
  noun,
  statusArea,
  me,
  dom,
  mintTimeoutMs = 90_000,
  allowReplacement = false
}: MintPaneInstanceOptions): Promise<MintedPaneInstance> {
  if (!pane.mintNew) throw new PaneMintError(`The ${noun} pane cannot create new items.`)

  let normalizedName: string
  try {
    normalizedName = normalizeCreationName(name)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    setMintStatus(statusArea, 'error', message)
    throw new PaneMintError(message, error)
  }

  statusArea.replaceChildren()
  if (isExtensionlessSourceFile(pane, normalizedName)) {
    const message = 'A new text file needs an extension, such as .txt, .ttl, or .json.'
    setMintStatus(statusArea, 'error', message)
    throw new PaneMintError(message)
  }

  setMintStatus(statusArea, 'progress', `Creating ${normalizedName} ${noun}`)
  // Pane-rendered messages and setup UI stay in the status area after minting.
  const paneOutput = statusArea.appendChild(dom.createElement('div'))
  paneOutput.className = 'folder-pane-status-pane-output'

  const newBase = getNewInstanceBase(container, normalizedName)
  // Snapshot before the POST: a refresh while it is pending may list the new child itself.
  const knownDestinations = getKnownDestinations(context, container)
  if (!allowReplacement && hasKnownDestinationConflict(knownDestinations, newBase)) {
    const message = `A resource named "${normalizedName}" already exists in this folder. Choose a different name; replacement is not enabled.`
    setMintStatus(statusArea, 'error', message)
    throw new PaneMintError(message)
  }
  let effectiveNewBase = newBase
  if (createsContainer(pane)) {
    try {
      effectiveNewBase = await createPaneContainer(context, container, normalizedName, allowReplacement, knownDestinations)
    } catch (error) {
      if (error instanceof PaneMintError) {
        setMintStatus(statusArea, 'error', `Unable to create ${noun} "${name}": ${error.message}`)
        throw error
      }
      const reason = error instanceof Error ? error.message : String(error)
      setMintStatus(statusArea, 'error', `Unable to create ${noun} "${name}": could not create its container: ${reason}`)
      throw new PaneMintError(reason, error)
    }
  }
  const timeoutMessage = `The ${noun} pane did not finish creating the resource within ${mintTimeoutMs}ms. The result is uncertain; refresh the folder before retrying.`
  let result: MintNewResult | undefined
  try {
    const mintOptions = {
      folder: container,
      newBase: effectiveNewBase,
      title: normalizedName,
      pane,
      noun,
      div: paneOutput,
      dom,
      me,
      iconEle: dom.createElement('img'),
      noIndexHTML: true
    }
    result = await mintWithTimeout(pane, context, mintOptions, timeoutMessage, mintTimeoutMs)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    setMintStatus(statusArea, 'error', `Unable to create ${noun} "${name}": ${reason}`)
    throw new PaneMintError(reason, error)
  }

  if (!result?.newInstance) {
    // Some panes (e.g. issue-pane) report failures into `div` and resolve undefined.
    const paneMessage = paneOutput.textContent?.trim()
    setMintStatus(statusArea, 'error', paneMessage
      ? `Unable to create ${noun} "${name}". The ${noun} pane reported:`
      : `Unable to create ${noun} "${name}": the pane did not return a new resource.`)
    throw new PaneMintError(paneMessage || 'The pane did not return a new resource')
  }

  statusArea.replaceChildren()

  const sym = (uri: string) => context.session.store.sym(uri)
  return {
    newBase: effectiveNewBase,
    newInstance: result.newInstance,
    containedResource: getContainedResource(container, effectiveNewBase, result.newInstance, sym)
  }
}

export {
  getContainedResource,
  getNewInstanceBase,
  isExtensionlessSourceFile,
  mintPaneInstance,
  setMintStatus
}
