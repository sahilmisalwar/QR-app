export function validTeamEmail(email: string) {
  return (
    email.length <= 254 &&
    /^[^\s@<>(),;:"\[\]]+@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]{2,63}$/i.test(
      email,
    )
  );
}
