export interface SseMessage {
  id?: string;
  event?: string;
  data: string;
}

export function createSseParser(onMessage: (message: SseMessage) => void): {
  push(chunk: string): void;
} {
  let line = "";
  let afterCr = false;
  let id: string | undefined;
  let event: string | undefined;
  let data: string[] = [];

  function acceptLine(value: string) {
    if (value === "") {
      if (data.length > 0) {
        onMessage({
          ...(id === undefined ? {} : { id }),
          ...(event ? { event } : {}),
          data: data.join("\n"),
        });
      }
      id = undefined;
      event = undefined;
      data = [];
      return;
    }
    const separator = value.indexOf(":");
    const name = separator < 0 ? value : value.slice(0, separator);
    let field = separator < 0 ? "" : value.slice(separator + 1);
    if (field.startsWith(" ")) field = field.slice(1);
    switch (name) {
      case "data":
        data.push(field);
        break;
      case "id":
        if (!field.includes("\0")) id = field;
        break;
      case "event":
        event = field;
        break;
    }
  }

  return {
    push(chunk) {
      for (const char of chunk) {
        if (afterCr) {
          afterCr = false;
          if (char === "\n") continue;
        }
        if (char === "\n" || char === "\r") {
          acceptLine(line);
          line = "";
          afterCr = char === "\r";
        } else {
          line += char;
        }
      }
    },
  };
}
