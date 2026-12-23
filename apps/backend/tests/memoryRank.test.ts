import { expect, test } from "bun:test";
import { asking, rank } from "../src/services/memory/recall";

const items = [
    "Deployments run on Fridays from the release branch.",
    "The login form validates email addresses in src/auth/login.ts.",
    "Die Datenbank läuft auf Port 27017.",
    "Use tabs for indentation.",
    "Run the tests with bun test --bail.",
    "Las migraciones se ejecutan antes de desplegar.",
].map((text) => ({ text }));
const found = (prompt: string) => rank(prompt, items).map((i) => i.text);

test("stems, names and rare words find what fits", () => {
    expect(found("when do we deploy the release?")[0]).toStartWith("Deployments");
    expect(found("why does login.ts reject my address")[0]).toStartWith("The login form");
    expect(found("auf welchem port laufen die datenbanken")[0]).toStartWith("Die Datenbank");
    expect(found("ejecuta la migración")[0]).toStartWith("Las migraciones");
});

test("a weak match or none is not returned", () => {
    expect(found("please fix the code in this file")).toEqual([]);
    expect(found("make the header blue")).toEqual([]);
    expect(found("")).toEqual([]);
    const many = Array.from({ length: 200 }, (_, i) => ({ text: `The button on page ${i} was restyled.` }));
    expect(rank("restyle the button", many)).toEqual([]); // words everything has
});

test("part of a name is not the name", () => {
    const list = [{ text: "Rounded the sums in src/pay/totals.ts." }, { text: "Renamed handleLoginError in the form." }, { text: "Restyled the sidebar." }];
    const earlier = (prompt: string) => rank(prompt, list, undefined, false).map((i) => i.text);
    for (const prompt of ["what is the total?", "show the login", "the sidebar again"]) expect([prompt, earlier(prompt)]).toEqual([prompt, []]);
    for (const prompt of ["open totals.ts", "look at src/pay/totals", "what did totals do?", "the handleLoginError function"]) expect([prompt, earlier(prompt).length]).toEqual([prompt, 1]);
    expect(rank("the sidebar again", list)).toHaveLength(1); // for a fact one rare word of its own is enough
    expect(rank("what is the total?", list)).toEqual([]);
});

test("thanks and agreement ask for nothing; a request to go on borrows the chat's words", () => {
    for (const prompt of ["thanks!", "ok great", "danke", "gracias", "yes", "looks good, thank you so much"]) expect([prompt, asking(prompt, "the parser").size]).toEqual([prompt, 0]);
    for (const prompt of ["continue", "ok do it", "fix that"]) expect([prompt, asking(prompt, "the parser").has("pars")]).toEqual([prompt, true]);
});
