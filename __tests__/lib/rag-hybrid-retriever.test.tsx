import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react-native';
import ConversationalCitationCard from '@/components/ConversationalCitationCard';
import {
  RagRetrieverError,
  chunkDocument,
  evaluateHybridRetriever,
  retrieveGroundedChunks,
  type EmbeddingProvider,
  type JudgedQuery,
} from '@/lib/rag-hybrid-retriever';

const embedForTests: EmbeddingProvider = async (texts) =>
  texts.map((t) => {
    const l = t.toLowerCase();
    return [
      l.includes('visa') || l.includes('employment pass') || l.includes('sponsorship') || l.includes('work permit') ? 1 : 0.05,
      l.includes('medical') || l.includes('clinic') || l.includes('doctor') || l.includes('healthcare') ? 1 : 0.05,
      l.includes('payout') || l.includes('billing') || l.includes('invoice') || l.includes('settlement') ? 1 : 0.05,
    ];
  });

describe('Hybrid RAG Chunking, Semantic Search & Citation Card', () => {
  it('1. normal case: chunks text with overlap, retrieves grounded hits, and selects citation chip', async () => {
    const doc = 'Applicants need work permit approval before relocation start dates. Processing takes fourteen days for approved employers.';
    const chunks = chunkDocument('ep-guide', doc, 8, 2, { jurisdiction: 'SG' });
    expect(chunks.length).toBeGreaterThanOrEqual(2);

    const hits = await retrieveGroundedChunks(
      'How fast is employment pass sponsorship?',
      chunks,
      { topK: 2, minScore: 0.4, semanticWeight: 0.7, metadataFilter: { jurisdiction: 'SG' } },
      embedForTests,
    );
    expect(hits.length).toBeGreaterThanOrEqual(1);

    const onSelect = jest.fn();
    render(<ConversationalCitationCard answer="Approved sponsors complete processing in 14 days." citations={hits} onSelectCitation={onSelect} />);
    const btns = screen.getAllByRole('button');
    fireEvent.press(btns[0]);
    expect(onSelect).toHaveBeenCalledWith(hits[0]);
  });

  it('2. empty input: rejects blank doc/query and empty chunk corpus', async () => {
    expect(() => chunkDocument('doc-1', '   ')).toThrow(RagRetrieverError);
    await expect(retrieveGroundedChunks('   ', chunkDocument('d', 'hello world'))).rejects.toThrow(/non-empty/);
    await expect(retrieveGroundedChunks('hello', [])).rejects.toThrow(/empty/);
  });

  it('3. malformed input: rejects invalid overlap or policy bounds', async () => {
    expect(() => chunkDocument('doc-1', 'word '.repeat(20), 8, 8)).toThrow(/overlapWords/);
    await expect(
      retrieveGroundedChunks('query', chunkDocument('d', 'some sample text'), { topK: 0, minScore: 0.2, semanticWeight: 0.5 }),
    ).rejects.toThrow(/topK/);
    await expect(
      retrieveGroundedChunks('query', chunkDocument('d', 'some sample text'), { topK: 2, minScore: 1.5, semanticWeight: 0.5 }),
    ).rejects.toThrow(/minScore/);
  });

  it('4. boundary values: enforces topK cap and exact minScore threshold', async () => {
    const corpus = [...chunkDocument('doc-a', 'work permit approval takes two weeks'), ...chunkDocument('doc-b', 'medical clinic claim receipt rules')];
    const single = await retrieveGroundedChunks('work permit', corpus, { topK: 1, minScore: 0.0, semanticWeight: 0.5 }, embedForTests);
    expect(single).toHaveLength(1);
    const strict = await retrieveGroundedChunks('totally unrelated query', corpus, { topK: 2, minScore: 0.99, semanticWeight: 0.5 }, embedForTests);
    expect(strict).toEqual([]);
    render(<ConversationalCitationCard answer="Unsure" citations={strict} />);
    expect(screen.getByText(/No grounded source citations/)).toBeTruthy();
  });

  it('5. dependency failure: surfaces embedder error and renders retry CTA', async () => {
    const corpus = chunkDocument('d', 'work permit guide');
    await expect(
      retrieveGroundedChunks('visa', corpus, undefined, async () => { throw new Error('ETIMEDOUT embedding service'); }),
    ).rejects.toThrow(/ETIMEDOUT embedding service/);
    await expect(retrieveGroundedChunks('visa', corpus, undefined, async () => [[1, 2]])).rejects.toThrow(/mismatched vector count/);

    const onRetry = jest.fn();
    render(<ConversationalCitationCard answer="" citations={[]} error="Retrieval failed: ETIMEDOUT" onRetry={onRetry} />);
    fireEvent.press(screen.getByText('Retry Retrieval'));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it('6. property & 12-query judged benchmark: descending score invariant + Recall@2/MRR improvement', async () => {
    const corpus = [
      ...chunkDocument('ep-doc', 'Foreign hires hold a valid work permit issued after employer sponsorship filing.', 20, 4, { topic: 'visa' }),
      ...chunkDocument('med-doc', 'Hospital outpatient claims require signed clinic receipts uploaded before Friday.', 20, 4, { topic: 'health' }),
      ...chunkDocument('pay-doc', 'Merchant payout settlement runs daily after invoice reconciliation finishes.', 20, 4, { topic: 'billing' }),
    ];
    const judged: JudgedQuery[] = [
      { query: 'employment pass sponsorship', expectedDocId: 'ep-doc' },
      { query: 'doctor clinic billing receipt', expectedDocId: 'med-doc' },
      { query: 'settlement payout timeline', expectedDocId: 'pay-doc' },
      { query: 'visa relocation employer permit', expectedDocId: 'ep-doc' },
      { query: 'medical healthcare reimbursement', expectedDocId: 'med-doc' },
      { query: 'daily merchant invoice payout', expectedDocId: 'pay-doc' },
      { query: 'work authorization visa check', expectedDocId: 'ep-doc' },
      { query: 'outpatient doctor claim proof', expectedDocId: 'med-doc' },
      { query: 'billing transfer schedule', expectedDocId: 'pay-doc' },
      { query: 'sponsoring foreign worker visa', expectedDocId: 'ep-doc' },
      { query: 'healthcare clinic form upload', expectedDocId: 'med-doc' },
      { query: 'reconciled invoice settlement', expectedDocId: 'pay-doc' },
    ];
    const report = await evaluateHybridRetriever(judged, corpus, embedForTests, 1);
    expect(report.queries).toBe(12);
    expect(report.hybridRecallAtK).toBe(1);
    expect(report.hybridRecallAtK).toBeGreaterThan(report.lexicalRecallAtK);
    expect(report.hybridMrr).toBeGreaterThan(report.lexicalMrr);

    const ranked = await retrieveGroundedChunks('employment pass sponsorship', corpus, { topK: 3, minScore: 0, semanticWeight: 0.7 }, embedForTests);
    expect(ranked.length).toBeLessThanOrEqual(3);
    for (let i = 1; i < ranked.length; i += 1) {
      expect(ranked[i - 1].combinedScore).toBeGreaterThanOrEqual(ranked[i].combinedScore);
    }
    console.log('HYBRID_RAG_BENCHMARK', JSON.stringify(report));
  });
});
