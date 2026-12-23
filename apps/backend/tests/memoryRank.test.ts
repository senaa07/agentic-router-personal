import { expect, test } from "bun:test";
import { rank } from "../src/services/memory/recall";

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
