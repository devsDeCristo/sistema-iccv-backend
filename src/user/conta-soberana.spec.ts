import { ForbiddenException } from '@nestjs/common';
import { Role } from 'src/auth/roles';
import { UserService } from './user.service';

/**
 * Dev e super admin são soberanos: nada abaixo deles altera a conta deles. O
 * dev está acima do super admin — só ele mexe na conta de um super admin (além
 * do próprio). Vale para editar, trocar permissão e trocar a foto.
 */
describe('conta soberana (dev e super admin)', () => {
  const servico = new UserService({} as any, {} as any, {} as any) as any;
  const trava = (alvo: Role, quemPede: Role, propria = false) => () =>
    servico.assertDevAccountIsUntouchable(alvo, quemPede, propria);

  it('só o dev altera a conta de outro dev', () => {
    expect(trava(Role.DEV, Role.SUPER_ADMIN)).toThrow(ForbiddenException);
    expect(trava(Role.DEV, Role.ADMIN)).toThrow(ForbiddenException);
    expect(trava(Role.DEV, Role.DEV)).not.toThrow();
  });

  it('super admin não altera outro super admin; o dev altera', () => {
    expect(trava(Role.SUPER_ADMIN, Role.SUPER_ADMIN)).toThrow(
      ForbiddenException,
    );
    expect(trava(Role.SUPER_ADMIN, Role.DEV)).not.toThrow();
  });

  it('admin e tesouraria não alteram super admin (nem a foto)', () => {
    expect(trava(Role.SUPER_ADMIN, Role.ADMIN)).toThrow(ForbiddenException);
    expect(trava(Role.SUPER_ADMIN, Role.TESOURARIA)).toThrow(
      ForbiddenException,
    );
  });

  it('o super admin altera a própria conta', () => {
    expect(trava(Role.SUPER_ADMIN, Role.SUPER_ADMIN, true)).not.toThrow();
  });

  it('conta comum segue as outras travas, não esta', () => {
    expect(trava(Role.USER, Role.ADMIN)).not.toThrow();
  });
});
