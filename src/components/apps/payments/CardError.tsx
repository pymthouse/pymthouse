export default function CardError({ message }: Readonly<{ message: string | null }>) {
  return message ? (
    <p role="alert" className="text-sm text-rose-400">
      {message}
    </p>
  ) : null;
}
