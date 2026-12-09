"use client";

import { useEffect, useMemo, useState } from "react";

import { IndexerTallyDataClient } from "@/lib/tally-data/indexer";
import type {
  IndexerProposalStages,
  TallyAddressDisplayRecord,
  TallyDataClient,
} from "@/lib/tally-data/types";

const EMPTY_DISPLAY_RECORDS = new Map<string, TallyAddressDisplayRecord>();

let client: TallyDataClient | null = null;

type DisplayRecordsState = {
  addressKey: string;
  records: Map<string, TallyAddressDisplayRecord>;
  isLoading: boolean;
};

export type AddressDisplayRecordsState = {
  records: Map<string, TallyAddressDisplayRecord>;
  isLoading: boolean;
};

export function getTallyDataClient(): TallyDataClient {
  client ??= new IndexerTallyDataClient();
  return client;
}

/** A proposal's lifecycle stages from the indexer, or null when unknown */
export function getProposalStages(
  governorAddress: string,
  proposalId: string
): Promise<IndexerProposalStages | null> {
  return getTallyDataClient().getProposalStages(proposalId, governorAddress);
}

export async function getAddressDisplayRecords(
  addresses: string[]
): Promise<Map<string, TallyAddressDisplayRecord>> {
  return getTallyDataClient().getAddressDisplayRecords(addresses);
}

export async function getAddressDisplayRecord(
  address: string
): Promise<TallyAddressDisplayRecord | undefined> {
  return (await getAddressDisplayRecords([address])).get(address.toLowerCase());
}

function getAddressDisplayRecordKey(addresses: string[]): string {
  return Array.from(
    new Set(addresses.filter(Boolean).map((address) => address.toLowerCase()))
  )
    .sort()
    .join(",");
}

export function useAddressDisplayRecordsState(
  addresses: string[]
): AddressDisplayRecordsState {
  const addressKey = useMemo(
    () => getAddressDisplayRecordKey(addresses),
    [addresses]
  );
  const normalized = useMemo(
    () => (addressKey ? addressKey.split(",") : []),
    [addressKey]
  );
  const [state, setState] = useState<DisplayRecordsState>({
    addressKey: "",
    records: new Map(),
    isLoading: false,
  });

  useEffect(() => {
    let cancelled = false;

    if (normalized.length === 0) {
      return;
    }

    getAddressDisplayRecords(normalized)
      .then((nextRecords) => {
        if (!cancelled) {
          setState({
            addressKey,
            records: nextRecords,
            isLoading: false,
          });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setState({
            addressKey,
            records: new Map(),
            isLoading: false,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [addressKey, normalized]);

  if (!addressKey) {
    return { records: EMPTY_DISPLAY_RECORDS, isLoading: false };
  }

  if (state.addressKey !== addressKey) {
    return {
      records: EMPTY_DISPLAY_RECORDS,
      isLoading: true,
    };
  }

  return {
    records: state.records,
    isLoading: state.isLoading,
  };
}

export function useAddressDisplayRecords(
  addresses: string[]
): Map<string, TallyAddressDisplayRecord> {
  return useAddressDisplayRecordsState(addresses).records;
}

export function useAddressDisplayRecord(
  address: string
): TallyAddressDisplayRecord | undefined {
  const records = useAddressDisplayRecords(address ? [address] : []);
  return records.get(address.toLowerCase());
}

export type * from "@/lib/tally-data/types";
