export interface StarterRecipe {
  id: string;
  label: string;
  brief: string;
}

/** Real starter sentences for local servers that need no API key. Picking one only fills the brief box. */
export const STARTER_RECIPES: StarterRecipe[] = [
  {
    id: "plain",
    label: "Plain server",
    brief:
      "Build a local MCP server with a few simple tools that run on this computer and need no API key. Include a tool that changes text to uppercase and a tool that counts words in a text. Keep every tool result deterministic.",
  },
  {
    id: "notes",
    label: "Notes",
    brief:
      "Build a local MCP server with note tools that work on this computer and need no API key. Include a tool that saves a note by id, a tool that lists notes and a tool that searches notes by text. Keep notes in memory and replace a note with the same id, so the same input returns the same result.",
  },
  {
    id: "calculator",
    label: "Calculator",
    brief:
      "Build a local MCP server with a calculator tool that works on this computer and needs no API key. It should take two numbers and an operation (add, subtract, multiply or divide), return the result and reject division by zero with a plain error.",
  },
  {
    id: "datetime",
    label: "Date and time",
    brief:
      "Build a local MCP server with date and time tools that work on this computer and need no API key. Include a tool that converts an ISO date and time to UTC and a tool that adds a number of days to a date. Take the date as input so the same input always returns the same result.",
  },
  {
    id: "files",
    label: "Read local files",
    brief:
      "Build a local MCP server with a tool that reads a text file from the server's own folder and needs no API key. It should take a relative file path, return the text and a truncated flag, and reject paths that leave the server folder. Use the generated local file helper.",
  },
  {
    id: "random",
    label: "Random picker",
    brief:
      "Build a local MCP server with a random picker tool that works on this computer and needs no API key. It should take a list of items and a seed number, and pick one item the same way for the same seed so the same input returns the same result.",
  },
];
