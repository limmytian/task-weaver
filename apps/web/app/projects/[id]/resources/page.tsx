import Link from "next/link";
import { WorkerQuota } from "@/components/worker-quota";

export default async function Resources({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <main className="mx-auto h-full w-full max-w-5xl overflow-y-auto p-6">
    <Link className="mb-4 inline-block text-sm underline" href={`/projects/${id}`}>Back to project</Link>
    <WorkerQuota projectId={id} />
  </main>;
}
