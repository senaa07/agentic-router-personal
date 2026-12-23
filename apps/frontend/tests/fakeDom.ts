// Just enough of a DOM for react-dom to mount and update the real components: nothing is installed for tests.
// It draws nothing, so layout, scrolling and focus are not tested with it.
class Node {
    childNodes: any[] = [];
    parentNode: any = null;
    ownerDocument: any;
    nodeValue: string | null = null;
    constructor(
        public nodeType: number,
        public nodeName: string,
        doc?: any,
    ) {
        this.ownerDocument = doc;
    }
    get firstChild() {
        return this.childNodes[0] ?? null;
    }
    get lastChild() {
        return this.childNodes.at(-1) ?? null;
    }
    get nextSibling() {
        return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null;
    }
    appendChild(c: any) {
        return this.insertBefore(c, null);
    }
    insertBefore(c: any, before: any) {
        c.parentNode?.removeChild(c);
        const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
        this.childNodes.splice(at, 0, c);
        c.parentNode = this;
        return c;
    }
    removeChild(c: any) {
        this.childNodes.splice(this.childNodes.indexOf(c), 1);
        c.parentNode = null;
        return c;
    }
    set textContent(text: string) {
        this.childNodes = [];
        this.nodeValue = text;
    }
    addEventListener() {}
    removeEventListener() {}
    contains(other: any): boolean {
        return other === this || this.childNodes.some((c) => c.contains(other));
    }
}

class Element extends Node {
    style: any = { setProperty() {}, removeProperty() {} };
    attributes: Record<string, string> = {};
    namespaceURI = "http://www.w3.org/1999/xhtml";
    scrollTop = 0;
    scrollHeight = 0;
    clientHeight = 0;
    value = "";
    constructor(tag: string, doc: any) {
        super(1, tag.toUpperCase(), doc);
    }
    // A <select>'s, which react-dom reads
    get options() {
        return this.all().filter((e) => e.nodeName === "OPTION");
    }
    get tagName() {
        return this.nodeName;
    }
    setAttribute(k: string, v: unknown) {
        this.attributes[k] = String(v);
    }
    removeAttribute(k: string) {
        delete this.attributes[k];
    }
    getAttribute(k: string) {
        return this.attributes[k] ?? null;
    }
    hasAttribute(k: string) {
        return k in this.attributes;
    }
    // Every element below; the test picks by tag or attribute
    all(): Element[] {
        return this.childNodes.flatMap((c) => (c instanceof Element ? [c, ...c.all()] : []));
    }
    querySelector() {
        return null;
    }
    querySelectorAll() {
        return [];
    }
    getBoundingClientRect() {
        return { top: 0, bottom: 0, left: 0, width: 0 };
    }
    focus() {}
    closest() {
        return null;
    }
}

class Fragment extends Node {
    constructor() {
        super(11, "#fragment", (globalThis as any).document);
    }
}

// Radix Select reads the native value setter
class SelectProto {
    set value(_: string) {}
    get value() {
        return "";
    }
}

export function installDom() {
    const doc: any = new Node(9, "#document");
    doc.createElement = (tag: string) => new Element(tag, doc);
    doc.createElementNS = (_: string, tag: string) => new Element(tag, doc);
    doc.createTextNode = (text: string) => Object.assign(new Node(3, "#text", doc), { nodeValue: text });
    doc.createComment = (text: string) => Object.assign(new Node(8, "#comment", doc), { nodeValue: text });
    doc.createDocumentFragment = () => new Fragment();
    doc.documentElement = doc.createElement("html");
    doc.body = doc.createElement("body");
    doc.head = doc.createElement("head"); // sonner adds its styles there
    doc.getElementsByTagName = () => [doc.head];
    doc.activeElement = doc.body;
    doc.getElementById = () => null;
    doc.querySelector = () => null;
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    const globals = {
        document: doc,
        window: globalThis,
        Element,
        HTMLElement: Element,
        HTMLSelectElement: SelectProto,
        HTMLInputElement: Element,
        HTMLFormElement: class {},
        Event: globalThis.Event,
        ResizeObserver: class { observe() {} disconnect() {} },
        HTMLIFrameElement: class {},
        Node,
        DocumentFragment: Fragment,
        localStorage: storage,
        sessionStorage: storage,
        getSelection: () => null,
        getComputedStyle: () => ({ animationName: "none", display: "" }),
        requestAnimationFrame: (f: () => void) => setTimeout(f),
        IS_REACT_ACT_ENVIRONMENT: true,
    };
    // Put back afterwards: other test files share this process
    const before = Object.keys(globals).map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)] as const);
    for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true });
    return {
        body: doc.body as Element,
        restore() {
            for (const [k, d] of before) {
                if (d) Object.defineProperty(globalThis, k, d);
                else delete (globalThis as any)[k];
            }
        },
    };
}
