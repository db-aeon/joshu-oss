import { useEffect, useState } from "react";

import { resolvePortraitUrl } from "@joshu/jchat-ui";

export type JoshuIdentity = {
  name: string;
  imageUrl: string | null;
  avatarUrl: string | null;
  ownerDisplayName: string;
};

const IDENTITY_API = "/joshu/api/instance/identity";

export { resolvePortraitUrl };

export function useIdentity(): JoshuIdentity {
  const [identity, setIdentity] = useState<JoshuIdentity>({
    name: "John",
    imageUrl: null,
    avatarUrl: null,
    ownerDisplayName: "You",
  });

  useEffect(() => {
    let cancelled = false;
    fetch(IDENTITY_API, { cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return;
        const json = (await response.json()) as {
          name?: string;
          imageUrl?: string | null;
          avatarUrl?: string | null;
          owner?: { displayName?: string };
        };
        if (cancelled) return;
        setIdentity({
          name: json.name?.trim() || "John",
          imageUrl: json.imageUrl ?? null,
          avatarUrl: json.avatarUrl ?? null,
          ownerDisplayName: json.owner?.displayName?.trim() || "You",
        });
      })
      .catch(() => {
        /* keep defaults */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  return identity;
}
