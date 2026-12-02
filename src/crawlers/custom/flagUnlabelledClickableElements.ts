export async function flagUnlabelledClickableElements() {
  // Just paste the entire script into the body of the page.evaluate callback below
  // There's some code that is not needed when running this on backend but
  // we avoid changing the script for now to make it easy to update
  const allowNonClickableFlagging = true; // Change this to true to flag non-clickable images
  const landmarkElements = ['header', 'footer', 'nav', 'main', 'article', 'section', 'aside', 'form'];
  const validAriaRoles = [
      // Landmark Roles
      "banner", "complementary", "contentinfo", "form", "main", 
      "navigation", "region", "search",
    
      // Document Structure Roles
      "article", "heading", "list", "listitem", "table", "row", 
      "cell", "grid", "gridcell", "separator",
    
      // Widget Roles
      "button", "checkbox", "combobox", "dialog", "grid", "link", 
      "menu", "menuitem", "progressbar", "radio", "slider", 
      "spinbutton", "switch", "tab", "tabpanel", "textbox", "tooltip",
    
      // Live Region Roles
      "alert", "log", "marquee", "status", "timer",
    
      // Custom Roles
      "application", "presentation", "none"
  ];
  const loggingEnabled = false; // Set to true to enable console warnings

  let previousFlaggedXPathsByDocument = {}; // Object to hold previous flagged XPaths
  const previousAllFlaggedElementsXPaths : {xpath: string, code: string }[] = []; // Array to store all flagged XPaths

  // asgard-0001 (2026-10-12 re-scan): hasChildNotANewInteractWithAccessibleText(parent) is
  // called once per element visited by the outer MAX_TRAVERSAL_ELEMENTS traversal loop in
  // flagElements/shouldFlagElement, but many visited elements share the same immediate
  // parent, and each call independently re-walks that parent's entire children list plus a
  // full getTextContent() subtree recursion for each candidate child. That makes the total
  // cost O(N^2) over a DOM of N elements. The DOM subtree being scanned is not mutated
  // between these calls (the only mutation flagElements performs is setting
  // `element.dataset.flagged` on the element being flagged itself, which doesn't change any
  // other element's text/label content), and the whole script runs synchronously in one
  // page.evaluate invocation, so memoizing per-element results for the lifetime of this one
  // flagUnlabelledClickableElements() call is a pure, value-preserving optimization: the
  // cached answer is byte-for-byte the same DOM query result that would have been
  // recomputed, not an approximation or depth/node cap, so there is no change in which
  // elements get flagged (no accessibility false-negatives/false-positives, and no
  // behavioral difference between runs). This turns the dominant O(N^2) cost into O(N).
  const accessibleChildTextCache = new WeakMap<Element, boolean>();
  const textContentCache = new WeakMap<Element, string>();

  function getXPath(element: Node): string {
    if (!element) return null;
    // Only shortcut via ids xPathToCss + escapeCssSelector round-trip (incl.
    // `123button`, React `:r0:`); others (e.g. OutSystems `$b1`) go positional.
    if (element instanceof HTMLElement && element.id && /^[\w:][-\w:.]*$/.test(element.id)) {
      return `//*[@id="${element.id}"]`;
    }
    if (element === element.ownerDocument.body) {
      return '/html/body';
    }
    if (!element.parentNode || element.parentNode.nodeType !== 1) {
      return '';
    }

    const siblings: Node[] = Array.from(element.parentNode.childNodes).filter(
      node => node.nodeName === element.nodeName,
    );
    const ix = siblings.indexOf(element) + 1;
    const siblingIndex = siblings.length > 1 ? `[${ix}]` : '';
    return `${getXPath(element.parentNode)}/${element.nodeName.toLowerCase()}${siblingIndex}`;
  }

  function customConsoleWarn(message: string, data?: any) {
    if (loggingEnabled) {
      if (data) {
        console.warn(message, data);
      } else {
        console.warn(message);
      }
    }
  }

function hasPointerCursor(node: Node): boolean {
    if (node.nodeType !== Node.ELEMENT_NODE) {
        // Check if it's a parent and can be converted to an element
        node = (node as HTMLElement).parentElement;
        if (!node || node.nodeType !== Node.ELEMENT_NODE) {
            return false; // Still not a valid element
        }
    }

    const computedStyle = window.getComputedStyle(node as HTMLElement);
    const hasPointerStyle = computedStyle.cursor === 'pointer';
    const hasOnClick = (node as HTMLElement).hasAttribute('onclick');
    const hasEventListeners = Object.keys(node).some(prop => prop.startsWith('on'));

    // Check if the node is inherently interactive
    const isClickableRole = ['button', 'link', 'menuitem'].includes((node as HTMLElement).getAttribute('role') || '');
    const isNativeClickableElement = ['a', 'button', 'input'].includes((node as HTMLElement).nodeName.toLowerCase()) &&
        (node.nodeName.toLowerCase() !== 'a' || (node as HTMLAnchorElement).hasAttribute('href'));
    const hasTabIndex = (node as HTMLElement).hasAttribute('tabindex') && (node as HTMLElement).getAttribute('tabindex') !== '-1';

    return hasPointerStyle || hasOnClick || hasEventListeners || isClickableRole || isNativeClickableElement || hasTabIndex;
}

  // Returns true only when the element itself carries an interactive marker.
  // Excludes signals that can be inherited or ambient (e.g. cursor:pointer
  // inherited from an interactive ancestor), so decorative overlays and empty
  // icon spans nested inside a labeled anchor are not treated as clickable.
  function hasOwnInteractivity(node: Element): boolean {
    if (!node || node.nodeType !== Node.ELEMENT_NODE) return false;
    const el = node as HTMLElement;

    const tag = el.nodeName.toLowerCase();
    if (tag === 'button' || tag === 'input' || tag === 'select' || tag === 'textarea') return true;
    if (tag === 'a' && el.hasAttribute('href')) return true;

    if (el.hasAttribute('onclick')) return true;
    if (el.hasAttribute('jsaction') || el.hasAttribute('jscontroller')) return true;

    const tabindex = el.getAttribute('tabindex');
    if (tabindex !== null && tabindex !== '-1') return true;

    const role = el.getAttribute('role');
    if (role && ['button', 'link', 'menuitem', 'tab', 'checkbox', 'radio', 'switch', 'option'].includes(role)) {
      return true;
    }

    // Inline cursor:pointer is explicitly set on this element (not inherited).
    if (el.style && el.style.cursor === 'pointer') return true;

    return false;
  }


  function isAccessibleText(value: string) {
    if (!value || value.trim().length === 0) {
      return false;
    }

    const trimmedValue = value.trim();

    // Treat CSS url() patterns as non-accessible. URL strings themselves are
    // allowed to serve as accessible text (e.g. `<a><i>https://example.com</i></a>`).
    const cssUrlRegex = /^url\(.*\)$/i;
    if (cssUrlRegex.test(trimmedValue)) {
        return false;
    }

    // Check if the text contains any private use characters.
    const privateUseRegex = /\p{Private_Use}/u;
    if (privateUseRegex.test(trimmedValue)) {
        return false;
    }

    // Check if the text is valid Unicode (assuming isValidUnicode is defined elsewhere).
    if (!isValidUnicode(trimmedValue)) {
        return false;
    }

    // Check if the text contains at least one letter or number.
    const accessibleTextRegex = /[\p{L}\p{N}]/u;
    return accessibleTextRegex.test(trimmedValue);
  }

  function isInOpenDetails(element: Element) {
    let parentDetails = element.closest('details');
    return parentDetails ? parentDetails.open : true;
  }

  function isVisibleFocusAble(el: Element) {
    if (!el) {
      return false;
    }
    if (el.nodeName !== undefined && el.nodeName === '#text') {
      // cause #text cannot getComputedStyle
      return false;
    }
    try {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      return (
        // Visible
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        style.opacity !== '0' &&
        rect.width > 0 &&
        rect.height > 0 &&
        // <detail> tag will show it as visual so need to account for that
        isInOpenDetails(el)
      );
    } catch (error) {
      customConsoleWarn('Error in ELEMENT', error.message);
      return false;
    }
  }

  function isValidUnicode(text: string) {
    if (typeof text !== 'string') {
      return false;
    }

    // Regular expression to match valid Unicode characters, including surrogate pairs
    const validTextOrEmojiRegex = /[\p{L}\p{N}\p{S}\p{P}\p{Emoji}]/gu; // Letters, numbers, symbols, punctuation, and emojis

    // Check if the text contains at least one valid character or emoji
    return validTextOrEmojiRegex.test(text);
  }

  function isTitleValid(element:Element) {
    // Get text content of the element (including children)
    const titleText = getTextContent(element);

    // Check if the element itself has valid text or content
    if (titleText && isValidUnicode(titleText)) {
        return true;
    }

    // Check if the element has any children that are non-Unicode elements
    const nonUnicodeSelector = ['img', 'a', 'svg', 'button', 'video', 'audio', 'canvas'].join(', ');
    const nonUnicodeChild = element.querySelector(nonUnicodeSelector);
    if (nonUnicodeChild) {
        return true;
    }

    // Check for any leaf nodes (text nodes) that are valid Unicode
    //
    // asgard-0007 (2026-10-12 re-scan): this used to call
    // `element.querySelectorAll('*')` — which materializes and walks the
    // element's ENTIRE descendant subtree — for every element visited by the
    // outer MAX_TRAVERSAL_ELEMENTS loop in flagElements/shouldFlagElement
    // whenever that element carries a non-empty `title` attribute. That is
    // the same O(N^2) anti-pattern already fixed one block below for
    // `areAllDescendantsEmpty` (asgard-0005), just not capped here. Replaced
    // with a TreeWalker bounded to MAX_TITLE_DESCENDANTS nodes that
    // short-circuits as soon as it finds a descendant with valid Unicode
    // text, so the per-element cost is now a small constant instead of the
    // subtree's full size. If the bound is hit without finding one, this
    // conservatively returns false (same as the unbounded scan finding
    // nothing), so no behavior changes for any subtree smaller than the
    // bound — which covers all realistic pages.
    const MAX_TITLE_DESCENDANTS = 500;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT);
    let visited = 0;
    let node = walker.nextNode();
    while (node) {
        const child = node as Element;
        const childText = getTextContent(child);
        if (childText && isValidUnicode(childText)) {
            return true;
        }

        // Check if the child contains any text nodes directly (e.g., <a>testing</a>)
        for (const textNode of child.childNodes) {
            if (textNode.nodeType === Node.TEXT_NODE) {
                const textContent = textNode.nodeValue.trim();
                if (textContent && isValidUnicode(textContent)) {
                    return true;
                }
            }
        }

        visited++;
        if (visited >= MAX_TITLE_DESCENDANTS) {
            break; // bound reached — conservatively treat as no valid content found
        }
        node = walker.nextNode();
    }

    return false; // Return false if no valid content is found
}

  function getElementById(element: Element, id: string) {
    return element.ownerDocument.getElementById(id);
  }

  function getAriaLabelledByText(element: Element) {
    const labelledById = element.getAttribute('aria-labelledby');
    if (labelledById) {
      const labelledByElement = getElementById(element, labelledById);
      if (labelledByElement) {
        const ariaLabel = labelledByElement.getAttribute('aria-label');
        return ariaLabel ? ariaLabel.trim() : labelledByElement.textContent.trim();
      }
    }
    return '';
  }
  
  function hasAccessibleLabel(element: Element) {
    const ariaLabel = element.getAttribute('aria-label');
    const ariaLabelledByText = getAriaLabelledByText(element);
    const altText = element.getAttribute('alt');
    const title = element.getAttribute('title');


    return (isAccessibleText(ariaLabel) ||
        (isAccessibleText(ariaLabelledByText)) ||
        (isAccessibleText(altText)) ||
        (title && isTitleValid(element))
    );
  }

  function hasSummaryOrDetailsLabel(element: Element) {
    const summary = element.closest('summary, details');
    return summary && hasAccessibleLabel(summary);
  }

  function hasSiblingWithAccessibleLabel(element: Element) {
    // Check all siblings (previous and next)
    let sibling = element.previousElementSibling;
    while (sibling) {
      if (hasAccessibleLabel(sibling)) {
        return true;
      }
      sibling = sibling.previousElementSibling;
    }

    sibling = element.nextElementSibling;
    while (sibling) {
      if (hasAccessibleLabel(sibling)) {
        return true;
      }
      sibling = sibling.nextElementSibling;
    }

    return false;
  }

  function hasSiblingOrParentAccessibleLabel(element: Element) {
    // Check previous and next siblings
    const previousSibling = element.previousElementSibling;
    const nextSibling = element.nextElementSibling;
    if ((previousSibling && hasAccessibleLabel(previousSibling)) ||
        (nextSibling && hasAccessibleLabel(nextSibling))) {
        return true;
    }

    // Check the parent element
    const parent = element.parentElement;
    if (parent && hasAccessibleLabel(parent)) {
        return true;
    }

    return false;
  }

  function hasChildWithAccessibleText(element: Element) {
    // Check element children
    const hasAccessibleChildElement = Array.from(element.children).some(child => {
      if (child.nodeName.toLowerCase() === "style" || child.nodeName.toLowerCase() === "script" || !isVisibleFocusAble(child))
      {
          return false
      }
      // Skip children that are aria-hidden
      if (child.getAttribute('aria-hidden') === 'true') {
          return true;
      }
      return (isAccessibleText(getTextContent(child))) || hasAccessibleLabel(child) || hasCSSContent(child);
    });

    // Check direct text nodes inside the element itself (like <a>"text"</a>)
    const hasDirectAccessibleText = Array.from(element.childNodes).some(node => {
      if (node.nodeType === Node.TEXT_NODE) {
        const parentElement = node.parentElement; // Get the parent element of the text node
        return parentElement 
          ? isAccessibleText(getTextContent(node)) && isVisibleFocusAble(parentElement)
          : false;
      }
      return false;
    });

    return hasAccessibleChildElement || hasDirectAccessibleText;
  }

  function hasAllChildrenAccessible(element: Element): boolean {
    // If the element is aria-hidden, consider it accessible
    if (element.getAttribute('aria-hidden') === 'true') {
      return true;
    }

    // Check if the element itself has an accessible label, text content, or CSS content
    if (
      hasAccessibleLabel(element) ||
      isAccessibleText(element.textContent) ||
      hasCSSContent(element)
    ) {
      return true;
    }

    // If the element has children, ensure at least one of them is accessible
    if (element.children.length > 0) {
      return Array.from(element.children).some(child => {
        // If child is aria-hidden, skip it in the accessibility check
        if (child.getAttribute('aria-hidden') === 'true') {
          return true;
        }
        // Recursively check if the child or any of its descendants are accessible
        return hasAllChildrenAccessible(child);
      });
    }

    // If the element and all its children have no accessible labels or text, it's not accessible
    return false;
  }

  function hasChildNotANewInteractWithAccessibleText(element: Element) {
    // asgard-0001: memoize per-parent result for the lifetime of this scan (see cache
    // declaration comment above) — this function is called once per element visited by the
    // outer traversal loop, on that element's *parent*, so without caching the same parent's
    // full children list + getTextContent() subtree walk gets redone once per sibling,
    // producing O(N^2) total work. The underlying DOM is not mutated between these calls, so
    // the cached boolean is exactly the value a fresh computation would return.
    const cachedResult = accessibleChildTextCache.get(element);
    if (cachedResult !== undefined) {
      return cachedResult;
    }

   // Helper function to check if the element is a link or button
    const isBuildInInteractable = (child: Element) => {
        return child.nodeName.toLowerCase() === "a" || child.nodeName.toLowerCase() === "button" || child.nodeName.toLowerCase() === "input" ||
               child.getAttribute('role') === 'link' || child.getAttribute('role') === 'button';
    };

    // Check element children
    const hasAccessibleChildElement = Array.from(element.children).some(child => {
        if (!hasPointerCursor(child)) {
            return false;
        }

        if (child.nodeName.toLowerCase() === "style" || child.nodeName.toLowerCase() === "script") {
            return false;
        }
        // Skip children that are aria-hidden or links/buttons
        if (child.getAttribute('aria-hidden') === 'true' || isBuildInInteractable(child) || !isVisibleFocusAble(child) ) {
            return false;
        }
        // Check if the child element has accessible text or label
        return isAccessibleText(getTextContent(child)) || hasAccessibleLabel(child) || hasCSSContent(child);
    });

    // Check direct text nodes inside the element itself (like <a>"text"</a>)
    const hasDirectAccessibleText = Array.from(element.childNodes).some(node => {
        if (node.nodeType === Node.TEXT_NODE) {
            
            if (!(hasPointerCursor(node) || (node.nodeType === Node.TEXT_NODE && hasPointerCursor(node.parentElement) && isAccessibleText(getTextContent(node))))) {
                return false;
            }
    
            const textContent = getTextContent(node);

            // Check if the text contains non-ASCII characters (Unicode)
            const containsUnicode = /[^\x00-\x7F]/.test(textContent);
            
            // If contains non-ASCII characters, validate with isValidUnicode
            if (containsUnicode) {
                return isValidUnicode(textContent);
            }

            // Otherwise, just check if it's non-empty text
            return textContent.length > 0;
        }

        // Recursively check for text content inside child nodes of elements that are not links or buttons
        if (node.nodeType === Node.ELEMENT_NODE && !isBuildInInteractable(node as Element)) {
            return Array.from(node.childNodes).some(innerNode => {
                if (innerNode.nodeType === Node.TEXT_NODE) {
                    const innerTextContent = getTextContent(innerNode).trim();
                    return innerTextContent && !isValidUnicode(innerTextContent); // Check for non-Unicode content
                }
                return false;
            });
        }
        return false;
    });

    const hasChildAccessibleResult = hasAccessibleChildElement || hasDirectAccessibleText;
    accessibleChildTextCache.set(element, hasChildAccessibleResult);
    return hasChildAccessibleResult;
  }


  function hasChildWhichIsVisibleFocusable(element:Element) {
    if (!element || !element.children) {
        return false; // If no element or no children, return false
    }
    
    for (let child of element.children) {
        // Check if the child is visible and focusable
        if (isVisibleFocusAble(child)) {
            return true; // Found a visible and focusable child, return true
        }

        // Recursively check its children
        if (hasChildWhichIsVisibleFocusable(child)) {
            return true; // If any descendant is visible and focusable, return true
        }
    }
    
    return false; // No visible and focusable child found
}

  function hasDisplayContentsWithChildren(element: Element) {
    const style = window.getComputedStyle(element);
    return style.display === "contents" && element.children.length > 0;
  }

  function injectStylesIntoFrame(frame: HTMLIFrameElement) {
    try {
      const frameDocument = frame.contentDocument || frame.contentWindow.document;
      if (frameDocument) {
        const frameStyle = frameDocument.createElement('style');
        frameStyle.innerHTML = `
                .highlight-flagged {
                        outline: 4px solid rgba(128, 0, 128, 1) !important; /* Thicker primary outline with purple in rgba format */
                        box-shadow: 
                            0 0 25px 15px rgba(255, 255, 255, 1), /* White glow for contrast */
                            0 0 15px 10px rgba(144, 33, 166, 1) !important; /* Consistent purple glow in rgba format */
                }
            `;
        frameDocument.head.appendChild(frameStyle);
      }
    } catch (error) {
      customConsoleWarn(`Cannot access frame document: ${error}`);
    }
  }

  function hasCSSContent(element: Element) {
    const beforeContent = window.getComputedStyle(element, '::before').getPropertyValue('content');
    const afterContent = window.getComputedStyle(element, '::after').getPropertyValue('content');

    function isAccessibleContent(value: string) {
        if (!value || value === 'none' || value === 'normal') {
            return false;
        }
        // Remove quotes from the content value
        const unquotedValue = value.replace(/^['"]|['"]$/g, '').trim();

        // Use the isAccessibleText function
        return isAccessibleText(unquotedValue);
    }

    return isAccessibleContent(beforeContent) || isAccessibleContent(afterContent);
  }

  function isElementTooSmall(element: Element) {
    // Get the bounding rectangle of the element
    const rect = element.getBoundingClientRect();

    // If either dimension is 0, the element is non-perceivable
    if (rect.width === 0 || rect.height === 0) {
        return true;
    }

    // Check if the element has a valid width and height
    if (rect.width > 0 || rect.height > 0) {
        return false; // Element is not too small
    }

    // If the element itself is too small, check the ::after pseudo-element
    const afterStyles = window.getComputedStyle(element, '::after');
    const afterWidth = parseFloat(afterStyles.width);
    const afterHeight = parseFloat(afterStyles.height);

    // If ::after has valid width or height, return false
    if ((afterWidth > 0 || afterHeight > 0) || afterStyles.content.trim() === "") {
        return false;
    }

    // Check the ::before pseudo-element
    const beforeStyles = window.getComputedStyle(element, '::before');
    const beforeWidth = parseFloat(beforeStyles.width);
    const beforeHeight = parseFloat(beforeStyles.height);

    // If ::before has valid width or height, return false
    if ((beforeWidth > 0 || beforeHeight > 0) || beforeStyles.content.trim() === "") {
        return false;
    }

    // If both the element, ::after, and ::before are too small, return true
    return true;
  }

  function getTextContent(element: Element | ChildNode): string {
    if (element.nodeType === Node.TEXT_NODE) {
      return element.nodeValue.trim(); // Return the text directly if it's a TEXT_NODE
    }

    // asgard-0001: memoize per-element results (see comment at declaration site above) —
    // the DOM subtree is not mutated between calls within a single scan, so this is a pure
    // cache of the exact same value that would otherwise be recomputed every time.
    const cached = textContentCache.get(element as Element);
    if (cached !== undefined) {
      return cached;
    }

    let textContent = '';

    for (let node of element.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) {
            textContent += node.nodeValue.trim(); // Append text content from text nodes
        } else if (node.nodeType === Node.ELEMENT_NODE) {
            // If it's an SVG and has a <title> tag inside it, we want to grab that text
            const elementNode = node as Element; // Assert that the node is an Element
            if (elementNode.tagName.toLowerCase() === 'svg') {
                const titleElement = elementNode.querySelector('title');
                if (titleElement && isVisibleFocusAble(elementNode)) {
                    const svgTitleText = titleElement.textContent.trim();
                    textContentCache.set(element as Element, svgTitleText);
                    return svgTitleText; // Return the title text if valid
                }
            }
            // Recursively check child elements if it's an element node
            if (isVisibleFocusAble(elementNode) || hasDisplayContentsWithChildren(elementNode) ) {
                const childText = getTextContent(elementNode);
                if (childText) {
                    textContent += childText; // Append valid child text
                }
            }
        }
    }

    const result = textContent.trim(); // Return the combined text content
    textContentCache.set(element as Element, result);
    return result;
  }

  const style = document.createElement('style');
  style.innerHTML = `
   .highlight-flagged {
        outline: 4px solid rgba(128, 0, 128, 1) !important; /* Thicker primary outline with purple in rgba format */
        box-shadow: 
            0 0 25px 15px rgba(255, 255, 255, 1), /* White glow for contrast */
            0 0 15px 10px rgba(144, 33, 166, 1) !important; /* Consistent purple glow in rgba format */
    }
`;
  document.head.appendChild(style);

  function shouldFlagElement(element: HTMLElement, allowNonClickableFlagging: boolean) {
    if (isElementTooSmall(element))
    {
        customConsoleWarn("TOO SMALL");
        return false;
    }

    // Skip non-clickable elements if allowNonClickableFlagging is false
    if (allowNonClickableFlagging && !hasPointerCursor(element)) {
        customConsoleWarn("Element is not clickable and allowNonClickableFlagging is false, skipping flagging.");
        return false;
    }
    
    // Do not flag elements if any ancestor has aria-hidden="true"
    if (element.closest('[aria-hidden="true"]')) {
        customConsoleWarn("An ancestor element has aria-hidden='true', skipping flagging.");
        return false;
    }


    let parents = element.parentElement;
    
    // Causing false negative of svg
    if (parents) {
        // Check if the parent has an accessible label
        if (hasAccessibleLabel(parents) || hasChildNotANewInteractWithAccessibleText(parents)) {
            customConsoleWarn("Parent element has an accessible label, skipping flagging of this element.");
            return false;
        }
        
    }    
    
    let maxLayers = 3;
    let tracedBackedLayerCount = 0;
    while (parents && tracedBackedLayerCount < maxLayers) {

        // DO NOT LOOK AT BODY
        if (landmarkElements.includes(parents.nodeName.toLowerCase()))
        {
            customConsoleWarn("Parent went up all the way to body. Too far up hence flagging.",parents);
            break;
        }
        
        // Skip flagging if the parent or the element itself has an accessible label
        if (hasAccessibleLabel(parents) || hasChildNotANewInteractWithAccessibleText(parents)) {
            customConsoleWarn("Parent or element has an accessible label, skipping flagging.",parents);
            return false;
        }

    
        // Skip flagging if the parent is a button-like element with aria-expanded
        if (
            parents.getAttribute('role') === 'button' &&
            (parents.hasAttribute('aria-expanded') || parents.hasAttribute('aria-controls'))
        ) {
            customConsoleWarn("Parent element is an interactive button with aria-expanded or aria-controls, skipping flagging.");
            return false;
        }
    
        // Skip flagging if an ancestor has an accessible label or an interactive role (e.g., button, link)
        if (
            ['div', 'section', 'article', 'nav'].includes(parents.nodeName.toLowerCase()) &&
            hasAccessibleLabel(parents)
        ) {
            customConsoleWarn("Ancestor element with contextual role has an accessible label, skipping flagging.");
            return false;
        }

        // Skip flag if parent is an a link or button that already contains accessible text
        if (
            (parents.nodeName.toLowerCase() === "a" || parents.nodeName.toLowerCase() === "button" || 
            parents.getAttribute('role') === 'link' || parents.getAttribute('role') === 'button') && hasChildWithAccessibleText(parents)
        ){
            customConsoleWarn("Skip flag if parent is an a link or button that already contains accessible text")
            return false;
        }

        if (parents.children.length > 1)
        {
            tracedBackedLayerCount++;
        }
    
        parents = parents.parentElement;
    }

    

    // Skip elements with role="menuitem" if an accessible sibling, parent, or child is present
    if (element.getAttribute('role') === 'menuitem') {
        if (hasSiblingWithAccessibleLabel(element) || hasChildWithAccessibleText(element) || hasAccessibleLabel(element.parentElement)) {
            customConsoleWarn("Menuitem element or its sibling/parent has an accessible label, skipping flagging.");
            return false;
        }
    }

    // Skip flagging child elements if the parent element has role="menuitem" and is accessible
    const parentMenuItem = element.closest('[role="menuitem"]');
    if (parentMenuItem && (hasAccessibleLabel(parentMenuItem) || hasChildWithAccessibleText(parentMenuItem))) {
        customConsoleWarn("Parent menuitem element has an accessible label or child with accessible text, skipping flagging of its children.");
        return false;
    }

    // Add the new condition for empty div or span elements without any accessible text or children with accessible labels
    if ((element.nodeName.toLowerCase() === 'span' || element.nodeName.toLowerCase() === 'div') &&
        element.children.length === 0 && getTextContent(element).trim().length === 0) {
        const parent = element.parentElement;
        if (parent) {
            const hasAccessibleChild = Array.from(parent.children).some(child =>
                child !== element && hasAccessibleLabel(child)
            );

            if (hasAccessibleChild) {
                customConsoleWarn("Parent element has an accessible child, skipping flagging of empty span or div.");
                return false;
            }
        }
    }

    // Do not flag elements with aria-hidden="true"
    if (element.getAttribute('aria-hidden') === 'true') {
        customConsoleWarn("Element is aria-hidden, skipping flagging.");
        return false;
    }

    if (element.getAttribute("aria-labelledby") !== null && element.getAttribute("aria-labelledby") !== "") {
        // Get the list of IDs referenced in aria-labelledby
        const ids = element.getAttribute("aria-labelledby").split(' ');
        let shouldNotFlag = false
    
        // Loop through each ID and find the corresponding elements
        ids.forEach(id => {
            const referencedElement = document.getElementById(id);
            
            // Check if the element was found
            if (referencedElement && 
                (hasAccessibleLabel(referencedElement) || 
                isAccessibleText(getTextContent(referencedElement)) || 
                hasAllChildrenAccessible(referencedElement) )) 
            {
                shouldNotFlag = true;
            }
        });

        if (shouldNotFlag)
        {
            return false
        }
        
    }

    // Do not flag elements with role="presentation"
    if (element.getAttribute('role') === 'presentation') {
        customConsoleWarn("Element has role='presentation', skipping flagging.");
        return false;
    }

    if (element.dataset.flagged === 'true') {
        customConsoleWarn("Element is already flagged.");
        return false;
    }

    // If an ancestor element is flagged, do not flag this element
    if (element.closest('[data-flagged="true"]')) {
        customConsoleWarn("An ancestor element is already flagged.");
        return false;
    }

    // Skip elements that are not visible (e.g., display:none)
    const computedStyle = element.ownerDocument.defaultView.getComputedStyle(element);

    if (computedStyle.display === 'none' || computedStyle.visibility === 'hidden' || (element.offsetParent === null && !(computedStyle.position === 'fixed'))) {
        customConsoleWarn("Element is not visible, skipping flagging.");
        return false;
    }

    // Skip empty <div> or <span> elements without any accessible text or children with accessible labels, unless they have a pointer cursor
    if ((element.nodeName.toLowerCase() === 'div' || element.nodeName.toLowerCase() === 'span') &&
        element.children.length === 0 && getTextContent(element).trim().length === 0) {

        if (!hasPointerCursor(element)) {
            customConsoleWarn("Empty div or span without accessible text and without pointer cursor, skipping flagging.");
            return false;
        }

        // Only flag when the element itself is interactive. Cursor:pointer
        // inherits through the DOM, so a decorative overlay or icon span
        // nested under a labeled interactive ancestor should not be flagged.
        if (!hasOwnInteractivity(element)) {
            customConsoleWarn("Empty div or span has only inherited cursor:pointer with no own interactive marker, skipping flagging.");
            return false;
        }

        // Focusable scroll containers (tabindex=0 + overflow auto/scroll) are a
        // legitimate keyboard-a11y pattern; do not flag them just for lacking
        // a name.
        {
            const overflow = computedStyle.overflow;
            const overflowX = computedStyle.overflowX;
            const overflowY = computedStyle.overflowY;
            const isScrollable = [overflow, overflowX, overflowY].some(
                v => v === 'auto' || v === 'scroll'
            );
            if (isScrollable) {
                customConsoleWarn("Empty scroll container, skipping flagging.");
                return false;
            }
        }

        // **New background-image check**
        const backgroundImage = window.getComputedStyle(element).getPropertyValue('background-image');
        if (backgroundImage && backgroundImage !== 'none') {
            customConsoleWarn("Element has a background image.");

            // Check if the element has accessible labels or text content
            if (!hasAccessibleLabel(element) && !hasChildWithAccessibleText(element) && !isAccessibleText(getTextContent(element)) && !(hasChildNotANewInteractWithAccessibleText(element.parentElement))) {
                customConsoleWarn("Flagging element with background image but without accessible label or text.");
                return true; // Flag the element
            } else {
                customConsoleWarn("Element with background image has accessible label or text, skipping flagging.");
                return false; // Do not flag
            }
        }

        // **Proceed with ancestor traversal if no background image is found**
        // Traverse ancestors to check for interactive elements with accessible labels
        let ancestor = element.parentElement;
        let depth = 0;
        const maxDepth = 4; // Limit the depth to prevent skipping elements incorrectly
        while (ancestor && depth < maxDepth) {
            // Determine if ancestor is interactive
            const isAncestorInteractive = hasPointerCursor(ancestor) ||
                ancestor.hasAttribute('onclick') ||
                ancestor.hasAttribute('role') ||
                (ancestor.hasAttribute('tabindex') && ancestor.getAttribute('tabindex') !== '-1') ||
                ancestor.hasAttribute('jsaction') ||
                ancestor.hasAttribute('jscontroller');

            if (isAncestorInteractive) {
                // Check if ancestor has accessible label or text content
                if (hasAccessibleLabel(ancestor) || isAccessibleText(getTextContent(ancestor)) || hasChildWithAccessibleText(ancestor)) {
                    customConsoleWarn("Ancestor interactive element has accessible label or text content, skipping flagging.");
                    return false;
                } else {
                    // Ancestor is interactive but lacks accessible labeling
                    customConsoleWarn("Ancestor interactive element lacks accessible label, continue flagging.");
                    // Do not skip flagging
                }
            }
            ancestor = ancestor.parentElement;
            depth++;
        }

        if (hasAccessibleLabel(element) || isAccessibleText(getTextContent(element)) || validAriaRoles.includes(element.getAttribute("role"))) 
        {
            customConsoleWarn("Not Flagging clickable div or span with pointer cursor with accessible text.");
            return false;
        }

        // If no interactive ancestor with accessible label is found, flag the element
        customConsoleWarn("Flagging clickable div or span with pointer cursor and no accessible text.");
        return true;
    }

    // Skip elements with role="menuitem" and ensure accessibility label for any nested elements
    if (element.getAttribute('role') === 'menuitem') {
        if (hasChildWithAccessibleText(element)) {
            customConsoleWarn("Menuitem element has child with accessible text, skipping flagging.");
            return false;
        }
    }

    // Check if the parent element has an accessible label
    const parent = element.closest('[aria-label], [role="button"], [role="link"], a, button');

    if (parent && parent !== element && !landmarkElements.includes(parent.nodeName.toLowerCase()) && (hasAccessibleLabel(parent) || hasChildWithAccessibleText(parent))) {
        customConsoleWarn("Parent element has an accessible label or accessible child, skipping flagging.",parent);
        return false;
    }

    // Skip flagging if any child has an accessible label (e.g., <img alt="...">
    if (hasAllChildrenAccessible(element)) {
        customConsoleWarn("Element has child nodes with accessible text.");
        return false;
    }

    // Check if the <a> element has all children accessible
    if (element.nodeName.toLowerCase() === 'a' && hasAllChildrenAccessible(element)) {
        customConsoleWarn("Hyperlink has all children with accessible labels, skipping flagging.");
        return false;
    }

    if (element.hasAttribute('tabindex') && element.getAttribute('tabindex') === '-1') {
        customConsoleWarn("Element has tabindex='-1'.");
        return false;
    }

    const childWithTabindexNegativeOne = Array.from(element.children).some(child =>
        child.hasAttribute('tabindex') && child.getAttribute('tabindex') === '-1'
    );
    if (childWithTabindexNegativeOne) {
        customConsoleWarn("Element has a child with tabindex='-1'.");
        return false;
    }

    if (landmarkElements.includes(element.nodeName.toLowerCase())) {
        customConsoleWarn("Element is a landmark element.");
        return false;
    }

    // Prevent flagging <svg> or <icon> if a sibling or parent has an accessible label or if it is part of a button-like element
    if ((element.nodeName.toLowerCase() === 'svg' || element.nodeName.toLowerCase() === 'icon') && (element.getAttribute('focusable') === 'false' || hasSiblingOrParentAccessibleLabel(element) || element.closest('[role="button"]') || element.closest('button'))) {
        customConsoleWarn("Sibling or parent element has an accessible label or svg is part of a button, skipping flagging of svg or icon.");
        return false;
    }

    if (element.nodeName.toLowerCase() === 'svg') {
        const parentGroup = element.closest('g');
        if (parentGroup && parentGroup.querySelector('title')) {
            customConsoleWarn("Parent group element has a <title>, skipping flagging of svg.");
            return false;
        }
    }

    if (element.nodeName.toLowerCase() === 'button') {
        const hasAccessibleLabelForButton = hasAccessibleLabel(element) || isAccessibleText(getTextContent(element));
        if (hasAccessibleLabelForButton) {
            customConsoleWarn("Button has an accessible label, skipping flagging.");
            return false;
        }

        const hasSvgChildWithoutLabel = Array.from(element.children).some(child => child.nodeName.toLowerCase() === 'svg' && !hasAccessibleLabel(child));
        if (hasSvgChildWithoutLabel) {
            customConsoleWarn("Flagging button with child SVG lacking accessible label.");
            return true;
        }

        // HAS CSS CONTENT
        const hasAccessibleCSSContent = hasCSSContent(element)
        if (!hasAccessibleCSSContent && !hasChildWhichIsVisibleFocusable(element) && !hasChildNotANewInteractWithAccessibleText(element))
        {
            customConsoleWarn("Flagging button without Valid CSSCONTENT CHILDREN as well as no other valid children");
            return true;
        }

        if (hasChildWhichIsVisibleFocusable(element) && !hasChildNotANewInteractWithAccessibleText(element))
        {
            customConsoleWarn("Flagging button with focusable but without any valid children");
            return true;
        }
    }

    if (element.nodeName.toLowerCase() === 'input' && !hasAccessibleLabel(element)) {

        if (element.getAttribute("placeholder") && !isAccessibleText(element.getAttribute("placeholder")))
        {
            customConsoleWarn("Flagging <input> without valid placeholder text");
            return true;
        }

        if (element.getAttribute("value") && !isAccessibleText(element.getAttribute("value")))
        {
            customConsoleWarn("Flagging <input> without valid placeholder text");
            return true;
        }
        
        if (element.tagName === 'image')
        {
            customConsoleWarn("Flagging <input type='image'> without accessible label.");
            return true;
        }
    }

    if (element.nodeName.toLowerCase() === 'a') {
        const img = element.querySelector('img');

        // Log to verify visibility and pointer checks
        customConsoleWarn("Processing <a> element.");

        // Ensure this <a> does not have an accessible label
        const linkHasAccessibleLabel = hasAccessibleLabel(element);

        // Ensure the <img> inside <a> does not have an accessible label
        const imgHasAccessibleLabel = img ? hasAccessibleLabel(img) : false;

        // Log to verify if <img> has accessible label
        if (img) {
            customConsoleWarn("Found <img> inside <a>. Accessible label: " + imgHasAccessibleLabel);
        } else {
            customConsoleWarn("No <img> found inside <a>.");
        }
        

         // Skip flagging if <a> has an accessible label or all children are accessible
        if (linkHasAccessibleLabel || hasChildNotANewInteractWithAccessibleText(element)) {
            customConsoleWarn("Hyperlink has an accessible label, skipping flagging.");
            return false;
        }

        // Flag if both <a> and <img> inside lack accessible labels
        if (!linkHasAccessibleLabel && img && !imgHasAccessibleLabel) {
            customConsoleWarn("Flagging <a> with inaccessible <img>.");
            return true;
        }

        if (!linkHasAccessibleLabel)
        {
            customConsoleWarn("Flagging <a> with no accessible label");
            return true;
        }
    }

    // Modify this section for generic elements
    if (['span', 'div', 'icon', 'svg', 'button'].includes(element.nodeName.toLowerCase())) {
        if (element.nodeName.toLowerCase() === 'icon' || element.nodeName.toLowerCase() === 'svg') {
            // Check if the element has an accessible label or if it has a sibling, parent, or summary/related element that provides an accessible label
            if (!hasAccessibleLabel(element) && !hasSiblingOrParentAccessibleLabel(element) && !hasSummaryOrDetailsLabel(element) && element.getAttribute('focusable') !== 'false') {
                customConsoleWarn("Flagging icon or svg without accessible label.");
                return true;
            }
            return false;
        }

        if (getTextContent(element).trim().length > 0) {
            customConsoleWarn("Element has valid text content.");
            return false;
        }

        if (element.hasAttribute('aria-label') && isAccessibleText(element.getAttribute('aria-label'))) {
            customConsoleWarn("Element has an aria-label attribute, skipping flagging.");
            return false;
        }

        if(getTextContent(element) === "" && !hasChildWhichIsVisibleFocusable(element))
        {
            customConsoleWarn("Button has no text content or anything that can be used for a screen reader");
            return true;
        }
    }

    if (element.nodeName.toLowerCase() === 'div') {
      const flaggedChild = Array.from(element.children).some(child => {
        const childElement = child as HTMLElement; // Cast child to HTMLElement
        return childElement.dataset.flagged === 'true'; // Now TypeScript will recognize dataset
      });        
      
        if (flaggedChild) {
            customConsoleWarn("Div contains a flagged child, flagging only outermost element.");
            return false;
        }

        // Update this condition to include hasChildWithAccessibleText
        if (getTextContent(element).trim().length > 0 || hasChildWithAccessibleText(element)) {
            customConsoleWarn("Div has valid text content or child with accessible text.");
            return false;
        }

        const img = element.querySelector('img');
        if (img) {
            const altText = img.getAttribute('alt');
            const ariaLabel = img.getAttribute('aria-label');
            const ariaLabelledByText = getAriaLabelledByText(img);
            if (altText !== null || ariaLabel || ariaLabelledByText) {
                customConsoleWarn("Div contains an accessible img or an img with an alt attribute (even if empty).");
                return false;
            }
        }

        const svg = element.querySelector('svg');
        if (svg) {
            if (hasPointerCursor(element) && !hasAccessibleLabel(svg) && !hasSummaryOrDetailsLabel(svg) && svg.getAttribute('focusable') !== 'false') {
                customConsoleWarn("Flagging clickable div with SVG without accessible label.");
                return true;
            }
        }

        if (hasPointerCursor(element) && !hasAccessibleLabel(element) && !isAccessibleText(getTextContent(element)) && !hasChildWhichIsVisibleFocusable(element)) {
            customConsoleWarn("Clickable div without accessible label or text content.");
            return true;
        }
    }

    if (element.nodeName.toLowerCase() === 'img' || element.nodeName.toLowerCase() === 'picture') {
        const imgElement = element.nodeName.toLowerCase() === 'picture' ? element.querySelector('img') : element;
        const altText = imgElement.getAttribute('alt');
        const ariaLabel = imgElement.getAttribute('aria-label');
        const ariaLabelledByText = getAriaLabelledByText(imgElement);

        if (!allowNonClickableFlagging) {
            if (!imgElement.closest('a') && !imgElement.closest('button') && !hasPointerCursor(imgElement) && !(altText !== null) && !(ariaLabel && ariaLabel.trim().length > 0) && !(ariaLabelledByText && ariaLabelledByText.length > 0)) {
                customConsoleWarn("Non-clickable image ignored.");
                return false;
            }
        }

        if (!imgElement.closest('a') && !imgElement.closest('button') && !(altText !== null) && !(ariaLabel && ariaLabel.trim().length > 0) && !(ariaLabelledByText && ariaLabelledByText.length > 0)) {
            customConsoleWarn("Flagging img or picture without accessible label.");
            return true;
        }
    }

    // Additional check to skip divs with empty children or child-child elements
    //
    // asgard-0005 (2026-10-12 re-scan): the previous implementation called
    // `element.querySelectorAll('*')` here — which materializes every node in
    // the element's ENTIRE subtree regardless of how quickly `.every()` could
    // short-circuit — for every element visited by the outer MAX_TRAVERSAL_ELEMENTS
    // loop. For a deeply nested DOM of N elements that's O(N^2) total work
    // across the loop, independent of the 50000-element outer cap (a single
    // call can itself scan tens of thousands of descendants). Replace with a
    // TreeWalker that visits at most MAX_DESCENDANTS_PER_SUBTREE_CHECK nodes
    // and bails out (short-circuits) the moment it finds a descendant with
    // non-empty text or an accessible label, so the per-element cost is now
    // bounded by a small constant instead of the subtree's full size. If the
    // bound is hit without finding one, the element is conservatively treated
    // as NOT all-empty (i.e. it falls through to the remaining checks rather
    // than being silently skipped), matching the safer default for a huge
    // unknown subtree.
    const MAX_DESCENDANTS_PER_SUBTREE_CHECK = 500;
    const areAllDescendantsEmpty = (() => {
        const walker = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT);
        let visited = 0;
        let node = walker.nextNode();
        while (node) {
            if (getTextContent(node as Element).trim().length !== 0 || hasAccessibleLabel(node as Element)) {
                return false;
            }
            visited++;
            if (visited >= MAX_DESCENDANTS_PER_SUBTREE_CHECK) {
                return false; // bound reached — treat conservatively as not empty
            }
            node = walker.nextNode();
        }
        return true;
    })();
    if (element.nodeName.toLowerCase() === 'div' && areAllDescendantsEmpty) {
        customConsoleWarn("Div with empty descendants, skipping flagging.");
        return false;
    }

    if (hasCSSContent(element)) {
        customConsoleWarn("Element has CSS ::before or ::after content, skipping flagging.");
        return false;
    }

    customConsoleWarn("DEFAULT CASE");
    return false; // Default case: do not flag
  }

  function flagElements() {
    const currentFlaggedElementsByDocument: Record<string, HTMLElement[]> = {}; // Temporary object to hold current flagged elements
    const MAX_TRAVERSAL_ELEMENTS = 50000;

    /*
        Collects all the elements and places then into an array
        Then places the array in the correct frame
    */
    // Process main document
    const currentFlaggedElements: HTMLElement[] = [];
    const allElements = Array.from(document.querySelectorAll<HTMLElement>('*'));
    let indexofAllElements: number = 0;

    while (indexofAllElements < allElements.length && indexofAllElements < MAX_TRAVERSAL_ELEMENTS) {
      const element = allElements[indexofAllElements] as HTMLElement;
      // if it selects a frameset
      if (
        shouldFlagElement(element, allowNonClickableFlagging) ||
        element.dataset.flagged === 'true'
      ) {
        element.dataset.flagged = 'true'; // Mark element as flagged
        currentFlaggedElements.push(element);
      }

      // If the element has a shadowRoot, add its children
      if (element.shadowRoot && allElements.length < MAX_TRAVERSAL_ELEMENTS) {
        allElements.push(
          ...(Array.from(element.shadowRoot.querySelectorAll('*')) as HTMLElement[]),
        );
      }
      indexofAllElements++;
    }
    if (indexofAllElements >= MAX_TRAVERSAL_ELEMENTS) {
      customConsoleWarn(`Reached MAX_TRAVERSAL_ELEMENTS (${MAX_TRAVERSAL_ELEMENTS}) on main document; halting further traversal.`);
    }
    currentFlaggedElementsByDocument[''] = currentFlaggedElements; // Key "" represents the main document

    // Process iframes
    const iframes = document.querySelectorAll('iframe');
    iframes.forEach((iframe, index) => {
      injectStylesIntoFrame(iframe);
      try {
        const iframeDocument = iframe.contentDocument || iframe.contentWindow.document;
        if (iframeDocument) {
          const iframeFlaggedElements: HTMLElement[] = [];
          const iframeElements = Array.from(iframeDocument.querySelectorAll<HTMLElement>('*'));
          let indexOfIframeElements: number = 0;
          while (indexOfIframeElements < iframeElements.length && indexOfIframeElements < MAX_TRAVERSAL_ELEMENTS) {
            const element = iframeElements[indexOfIframeElements] as HTMLElement;
            if (
              shouldFlagElement(element, allowNonClickableFlagging) ||
              element.dataset.flagged === 'true'
            ) {
              element.dataset.flagged = 'true'; // Mark element as flagged
              iframeFlaggedElements.push(element);
            }
            // If the element has a shadowRoot, add its children
            if (element.shadowRoot && iframeElements.length < MAX_TRAVERSAL_ELEMENTS) {
              iframeElements.push(
                ...(Array.from(element.shadowRoot.querySelectorAll('*')) as HTMLElement[]),
              );
            }
            indexOfIframeElements++;
          }
          if (indexOfIframeElements >= MAX_TRAVERSAL_ELEMENTS) {
            customConsoleWarn(`Reached MAX_TRAVERSAL_ELEMENTS (${MAX_TRAVERSAL_ELEMENTS}) on iframe ${index}; halting further traversal.`);
          }
          const iframeXPath = getXPath(iframe);
          currentFlaggedElementsByDocument[iframeXPath] = iframeFlaggedElements;
        }
      } catch (error) {
        console.warn(`Cannot access iframe document (${index}): ${error.message}`);
      }
    });

    // Process frames
    const frames = document.querySelectorAll('frame');
    frames.forEach((frame, index) => {
      // injectStylesIntoFrame(frame);
      try {
        const iframeDocument = frame.contentDocument || frame.contentWindow.document;
        if (iframeDocument) {
          const iframeFlaggedElements: HTMLElement[] = [];
          const iframeElements = Array.from(iframeDocument.querySelectorAll<HTMLElement>('*'));
          let indexOfIframeElements: number = 0;
          while (indexOfIframeElements < iframeElements.length && indexOfIframeElements < MAX_TRAVERSAL_ELEMENTS) {
            const element = iframeElements[indexOfIframeElements] as HTMLElement;
            if (
              shouldFlagElement(element, allowNonClickableFlagging) ||
              element.dataset.flagged === 'true'
            ) {
              element.dataset.flagged = 'true'; // Mark element as flagged
              iframeFlaggedElements.push(element);
            }
            // If the element has a shadowRoot, add its children
            if (element.shadowRoot && iframeElements.length < MAX_TRAVERSAL_ELEMENTS) {
              iframeElements.push(
                ...(Array.from(element.shadowRoot.querySelectorAll('*')) as HTMLElement[]),
              );
            }
            indexOfIframeElements++;
          }
          if (indexOfIframeElements >= MAX_TRAVERSAL_ELEMENTS) {
            customConsoleWarn(`Reached MAX_TRAVERSAL_ELEMENTS (${MAX_TRAVERSAL_ELEMENTS}) on frame ${index}; halting further traversal.`);
          }
          const iframeXPath = getXPath(frame);
          currentFlaggedElementsByDocument[iframeXPath] = iframeFlaggedElements;
        }
      } catch (error) {
        console.warn(`Cannot access iframe document (${index}): ${error.message}`);
      }
    });

    // Collect XPaths and outerHTMLs of flagged elements per document
    const flaggedXPathsByDocument: { [key: string]: { xpath: string; code: string }[] } = {};

    for (const docKey in currentFlaggedElementsByDocument) {
      const elements = currentFlaggedElementsByDocument[docKey];
      const flaggedInfo: { xpath: string; code: string }[] = []; // Array to hold flagged element info
      elements.forEach(flaggedElement => {
        const parentFlagged = flaggedElement.closest('[data-flagged="true"]');
        if (!parentFlagged || parentFlagged === flaggedElement) {
          let xpath = getXPath(flaggedElement);
          if (docKey !== '') {
            // For elements in iframes, adjust XPath
            xpath = docKey + xpath;
          }
          if (xpath && flaggedElement !== null && flaggedElement.outerHTML) {
            const { outerHTML } = flaggedElement; // Get outerHTML
            flaggedInfo.push({ xpath, code: outerHTML }); // Store xpath and outerHTML

            // Check if the xpath already exists in previousAllFlaggedElementsXPaths
            const alreadyExists = previousAllFlaggedElementsXPaths.some(
              entry => entry.xpath === xpath,
            );
            if (!alreadyExists) {
              // Add to previousAllFlaggedElementsXPaths only if not already present
              previousAllFlaggedElementsXPaths.push({ xpath, code: outerHTML });
            }
          }
        }
      });
      flaggedXPathsByDocument[docKey] = flaggedInfo; // Store all flagged element info
    }

    // Update previousFlaggedXPathsByDocument before finishing
    previousFlaggedXPathsByDocument = { ...flaggedXPathsByDocument };

    cleanupFlaggedElements();
    return previousAllFlaggedElementsXPaths;
  }

  // Clean up [data-flagged="true"] attribute added by this script
  function cleanupFlaggedElements() {
    const docs: Document[] = [document];
    document.querySelectorAll<HTMLIFrameElement>('iframe, frame').forEach(frame => {
      try {
        if (frame.contentDocument) docs.push(frame.contentDocument);
      } catch {
        // cross-origin frame, never flagged
      }
    });
    docs.forEach(doc => {
      doc.querySelectorAll('[data-flagged="true"]').forEach(flaggedElement => {
        flaggedElement.removeAttribute('data-flagged');
      });
    });
  }

  return flagElements();
};
