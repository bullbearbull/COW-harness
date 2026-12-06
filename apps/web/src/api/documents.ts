import { ApiClient, projectPath } from "./client";

export interface DocumentText {
  title: string;
  body: string;
}

export interface ProjectDocument extends DocumentText {
  id: string;
}

export interface DocumentsPage {
  documents: ProjectDocument[];
  nextCursor: string | null;
}

export class DocumentsClient extends ApiClient {
  listDocuments(cursor?: string, signal?: AbortSignal): Promise<DocumentsPage> {
    const query = cursor === undefined ? "" : `?${new URLSearchParams({ cursor })}`;
    return this.request(`${projectPath(this.connection)}/documents${query}`, undefined, signal);
  }

  async getDocument(id: string, signal?: AbortSignal): Promise<ProjectDocument> {
    const { document } = await this.request<{ document: ProjectDocument }>(
      `/api/documents/${encodeURIComponent(id)}`,
      undefined,
      signal,
    );
    return document;
  }

  async createDocument(input: DocumentText, key: string): Promise<ProjectDocument> {
    const { document } = await this.request<{ document: ProjectDocument }>(
      `${projectPath(this.connection)}/documents`,
      input,
      undefined,
      "POST",
      key,
    );
    return document;
  }

  async editDocument(id: string, input: DocumentText): Promise<ProjectDocument> {
    const { document } = await this.request<{ document: ProjectDocument }>(
      `/api/documents/${encodeURIComponent(id)}`,
      input,
      undefined,
      "PATCH",
    );
    return document;
  }
}
